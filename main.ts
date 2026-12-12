// Pump.fun 6h paper sprint bot (paper trading only, no real money).
//
// Idea: most fresh bonding-curve coins bleed to zero, but a minority get a real
// wave of many distinct buyers and run for minutes before reversing. Round-trip
// cost here is roughly 2.5% in curve fees plus own price impact, so churn is
// poison: this bot trades rarely, only into coins already showing broad,
// buy-dominant flow with moderate (not parabolic) momentum, sizes modestly
// inside the per-order reserve cap, and leaves on take-profit, a trailing
// stop, a hard stop-loss, a flow reversal, a creator sell, staleness, or a
// time stop. A pace guard loosens entry filters gradually if the count of
// distinct round-tripped coins risks falling short of the guardrail, while
// still refusing obviously dead curves. Fully deterministic: no clock, no
// randomness, no network; time is measured in slots from the first batch.

import { runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;
// Six hours of Solana slots at ~400ms each; used only for pacing, never sizing.
const TOTAL_SLOTS = 54_000;

interface TradeRec {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  creatorSell: boolean;
}

interface Coin {
  mint: string;
  creator: string | null;
  createdSlot: number | null;
  firstSeenSlot: number;
  lastTradeSlot: number;
  trades: TradeRec[];
  priceHist: { slot: number; price: number }[];
  peakPrice: number;
  entries: number;
  lastExitSlot: number;
}

interface Held {
  entrySlot: number;
  peakPnl: number;
  peakPrice: number;
  buyLamports: number;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const boughtCoins = new Set<string>();
const roundTripped = new Set<string>();
let firstSlot = -1;
let startCash = 0;
let ordersSent = 0;

function priceOf(vq: bigint, vt: bigint): number {
  if (vt === 0n) return 0;
  return Number(vq) / Number(vt);
}

function coinFor(mint: string, slot: number): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      mint,
      creator: null,
      createdSlot: null,
      firstSeenSlot: slot,
      lastTradeSlot: slot,
      trades: [],
      priceHist: [],
      peakPrice: 0,
      entries: 0,
      lastExitSlot: -100_000,
    };
    coins.set(mint, c);
  }
  return c;
}

interface Flow {
  buyVol: number;
  sellVol: number;
  buyers: number;
  sellers: number;
  trades: number;
  maxBuyShare: number;
  creatorSellVol: number;
}

function flowSince(c: Coin, fromSlot: number): Flow {
  let buyVol = 0;
  let sellVol = 0;
  let trades = 0;
  let maxBuy = 0;
  let creatorSellVol = 0;
  const buyers = new Set<string>();
  const sellers = new Set<string>();
  for (const t of c.trades) {
    if (t.slot < fromSlot) continue;
    trades++;
    if (t.buy) {
      buyVol += t.sol;
      buyers.add(t.user);
      if (t.sol > maxBuy) maxBuy = t.sol;
    } else {
      sellVol += t.sol;
      sellers.add(t.user);
      if (t.creatorSell) creatorSellVol += t.sol;
    }
  }
  return {
    buyVol,
    sellVol,
    buyers: buyers.size,
    sellers: sellers.size,
    trades,
    maxBuyShare: buyVol > 0 ? maxBuy / buyVol : 1,
    creatorSellVol,
  };
}

function priceAgo(c: Coin, slot: number): number {
  // Latest recorded price at or before `slot`; 0 when history starts later.
  let p = 0;
  for (const h of c.priceHist) {
    if (h.slot > slot) break;
    p = h.price;
  }
  return p;
}

await runBot({
  onHello(state) {
    startCash = Number(state.cash);
  },
  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    const elapsed = Math.max(0, slot - firstSlot);
    const frac = Math.min(1, elapsed / TOTAL_SLOTS);

    // ---- ingest fills: track round trips and position entry data ----
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      if (f.side === 'buy') {
        const amt = Number(f.quote_lamports);
        if (amt >= 0.01 * SOL) boughtCoins.add(f.mint);
        const h = held.get(f.mint) ?? { entrySlot: f.decided_slot, peakPnl: 0, peakPrice: 0, buyLamports: 0 };
        h.buyLamports += amt;
        held.set(f.mint, h);
      } else {
        if (boughtCoins.has(f.mint)) roundTripped.add(f.mint);
        if (!state.positions.has(f.mint)) {
          held.delete(f.mint);
          const c = coins.get(f.mint);
          if (c) c.lastExitSlot = slot;
        }
      }
    }
    // Positions we somehow hold without a fill record still need exit logic.
    for (const mint of state.positions.keys()) {
      if (!held.has(mint)) held.set(mint, { entrySlot: slot, peakPnl: 0, peakPrice: 0, buyLamports: 0 });
    }
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint)) held.delete(mint);
    }

    // ---- ingest events into per-coin flow history ----
    const touched = new Set<string>();
    for (const e of batch.events) {
      touched.add(e.mint);
      const c = coinFor(e.mint, e.slot);
      if (e.event === 'CreateEvent') {
        c.creator = e.creator;
        c.createdSlot = e.slot;
      } else if (e.event === 'TradeEvent') {
        if (c.creator === null) c.creator = e.creator;
        const sol = Number(e.quote_amount) / SOL;
        c.trades.push({
          slot: e.slot,
          buy: e.is_buy,
          sol,
          user: e.user,
          creatorSell: !e.is_buy && e.user === e.creator,
        });
        c.lastTradeSlot = e.slot;
        const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        if (p > 0) {
          c.priceHist.push({ slot: e.slot, price: p });
          if (p > c.peakPrice) c.peakPrice = p;
        }
      }
    }
    // Prune stale history so long replays stay light.
    if (batch.seq % 500 === 0) {
      for (const [mint, c] of coins) {
        const cutoff = slot - 4000;
        while (c.trades.length > 0 && c.trades[0].slot < cutoff) c.trades.shift();
        while (c.priceHist.length > 2 && c.priceHist[0].slot < cutoff) c.priceHist.shift();
        if (!state.positions.has(mint) && slot - c.lastTradeSlot > 20_000) coins.delete(mint);
      }
    }

    const pendingMints = new Set<string>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;
    const txFee = state.txFeeLamports();
    let free = state.freeCashLamports();

    // ---- exits first: freeing a slot matters more than a new entry ----
    const heldMints = [...state.positions.keys()].sort();
    for (const mint of heldMints) {
      if (orders.length >= maxOrders) break;
      if (pendingMints.has(mint)) continue;
      const pos = state.positions.get(mint)!;
      const curve = state.curves.get(mint);
      const h = held.get(mint)!;
      if (!curve || curve.complete) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      // Approximate sell proceeds: constant-product out, less ~1.25% curve fee.
      const vt = Number(curve.virtual_token_reserves);
      const vq = Number(curve.virtual_quote_reserves);
      const tokens = Number(pos.token_amount);
      const grossOut = vt + tokens > 0 ? (vq * tokens) / (vt + tokens) : 0;
      const netOut = grossOut * 0.9875;
      const cost = Number(pos.cost_lamports);
      const pnl = cost > 0 ? netOut / cost - 1 : 0;
      if (pnl > h.peakPnl) h.peakPnl = pnl;
      if (price > h.peakPrice) h.peakPrice = price;
      const heldSlots = slot - h.entrySlot;
      const c = coins.get(mint);
      const recent = c ? flowSince(c, slot - 150) : null;
      const creatorDump = c ? flowSince(c, Math.max(h.entrySlot, slot - 600)).creatorSellVol > 0.25 : false;

      let sell = false;
      let slippage = 1200;
      if (frac > 0.985) sell = true; // close ourselves before the flatten
      else if (pnl >= 0.55) sell = true; // take profit
      else if (h.peakPnl >= 0.60 && h.peakPrice > 0 && price < h.peakPrice * 0.82) sell = true;
      else if (h.peakPnl >= 0.20 && h.peakPrice > 0 && price < h.peakPrice * 0.88) sell = true;
      else if (pnl <= -0.12) { sell = true; slippage = 2500; } // hard stop
      else if (creatorDump) { sell = true; slippage = 2500; }
      else if (recent && recent.sellVol > 0.45 && recent.sellVol > recent.buyVol * 1.25 && pnl < 0.2) {
        sell = true; slippage = 2000; // flow flipped against us
      } else if (c && slot - c.lastTradeSlot > 600 && heldSlots > 600) sell = true; // dead coin
      else if (heldSlots > 3000 && pnl < 0.05) sell = true; // time stop
      else if (heldSlots > 7000 && pnl < 0.5) sell = true;

      if (sell && pos.token_amount > 0n) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: slippage });
        pendingMints.add(mint);
        free -= txFee;
        ordersSent++;
      }
    }

    // ---- entries ----
    const openCount = state.committedPositionCount();
    let slotsFree = state.hello.caps.max_open_positions - openCount;
    // Pace: distinct coins bought vs where the clock says we should be.
    const paceTarget = 24 * Math.pow(frac, 0.8);
    const deficit = paceTarget - boughtCoins.size;
    let loosen = 0;
    if (deficit > 4 || (frac > 0.75 && boughtCoins.size < 15)) loosen = 3;
    else if (deficit > 2.2 || (frac > 0.55 && boughtCoins.size < 10)) loosen = 2;
    else if (deficit > 0.8 || (frac > 0.2 && boughtCoins.size < 3)) loosen = 1;
    if (frac > 0.88 && boughtCoins.size < 20) loosen = 4;

    // Equity guard: if we are bleeding, shrink size; never chase drawdown.
    let equity = Number(state.cash);
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      if (!curve) continue;
      const vt = Number(curve.virtual_token_reserves);
      const vq = Number(curve.virtual_quote_reserves);
      const tokens = Number(pos.token_amount);
      if (vt + tokens > 0) equity += ((vq * tokens) / (vt + tokens)) * 0.9875;
    }
    const equityRatio = startCash > 0 ? equity / startCash : 1;
    const sizeScale = equityRatio < 0.88 ? 0.4 : equityRatio < 0.94 ? 0.65 : 1;

    interface Cand { mint: string; score: number; stake: bigint }
    const cands: Cand[] = [];
    if (slotsFree > 0 && (frac < 0.97 || (boughtCoins.size < 20 && frac < 0.98))) {
      for (const mint of touched) {
        if (state.positions.has(mint) || pendingMints.has(mint)) continue;
        const c = coins.get(mint);
        const curve = state.curves.get(mint);
        if (!c || !curve || curve.complete) continue;
        if (c.entries >= 2) continue;
        // Distinct coins first: no re-entry until the 20-coin guardrail is safe.
        if (boughtCoins.size < 20 && boughtCoins.has(mint)) continue;
        if (slot - c.lastExitSlot < 600) continue; // cooldown after an exit
        const reserveSol = Number(curve.real_quote_reserves) / SOL;
        const cap = state.maxBuyLamports(mint);
        if (cap < BigInt(0.04 * SOL)) continue; // too small to matter
        const age = c.createdSlot !== null ? slot - c.createdSlot : slot - c.firstSeenSlot;
        if (age < 15) continue; // let the first sniper chaos settle

        const win = flowSince(c, slot - 240);
        const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        if (price <= 0) continue;
        const past = priceAgo(c, slot - 240);
        const mom = past > 0 ? price / past - 1 : 0;
        const offPeak = c.peakPrice > 0 ? price / c.peakPrice - 1 : 0;
        const buyShare = win.buyVol + win.sellVol > 0 ? win.buyVol / (win.buyVol + win.sellVol) : 0;

        // Thresholds by loosen level; level 0 is the quality bar.
        const minReserve = [5, 4, 3, 2.2, 1.6][loosen];
        const maxReserve = 65;
        const minBuyVol = [1.2, 0.9, 0.65, 0.45, 0.3][loosen];
        const minBuyers = [7, 6, 5, 4, 3][loosen];
        const minBuyShare = [0.65, 0.61, 0.57, 0.53, 0.50][loosen];
        const minMom = [0.05, 0.02, 0.0, -0.05, -0.10][loosen];
        const maxMom = [0.45, 0.65, 1.0, 1.5, 2.2][loosen];
        // The wave must still be alive right now, not just over the window.
        const fresh = flowSince(c, slot - 60);
        const freshShare = fresh.buyVol + fresh.sellVol > 0
          ? fresh.buyVol / (fresh.buyVol + fresh.sellVol) : 0;
        const minFresh = [0.4, 0.3, 0.2, 0.12, 0.08][loosen];

        if (reserveSol < minReserve || reserveSol > maxReserve) continue;
        if (win.buyVol < minBuyVol || win.buyers < minBuyers || win.trades < 8) continue;
        if (buyShare < minBuyShare) continue;
        if (fresh.buyVol < minFresh || freshShare < 0.5) continue;
        if (mom < minMom || mom > maxMom) continue;
        if (offPeak < (loosen >= 2 ? -0.35 : -0.16)) continue; // rolling over
        if (win.maxBuyShare > (loosen >= 2 ? 0.65 : 0.5)) continue; // one-wallet bid
        if (win.creatorSellVol > (loosen >= 2 ? 0.4 : 0.15)) continue; // creator exiting
        if (age > 15_000 && loosen < 2) continue; // stale curve, wave already passed

        const isNew = !boughtCoins.has(mint);
        // Score: broad flow and healthy momentum first; new coins get a pace bonus.
        let score =
          Math.min(win.buyers, 25) * 1.2 +
          buyShare * 18 +
          Math.min(win.buyVol, 8) * 1.5 +
          Math.min(Math.max(mom, 0), 0.8) * 14 +
          Math.min(reserveSol, 40) * 0.12 -
          Math.max(0, mom - 0.7) * 10;
        if (isNew && boughtCoins.size < 20) score += 6;

        // Pace-driven entries (loosen > 0) are smaller: they exist for the
        // guardrail count, so cap what a weaker signal can lose.
        const loosenScale = [1, 0.9, 0.75, 0.6, 0.5][loosen];
        const baseStakeSol = (0.11 + Math.min(score, 60) / 60 * 0.15) * sizeScale * loosenScale;
        let stake = BigInt(Math.floor(baseStakeSol * SOL));
        const capUse = (cap * 95n) / 100n;
        if (stake > capUse) stake = capUse;
        if (stake < BigInt(0.03 * SOL)) continue;
        cands.push({ mint, score, stake });
      }
    }

    cands.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
    for (const cand of cands) {
      if (orders.length >= maxOrders || slotsFree <= 0) break;
      if (free < cand.stake + txFee) continue;
      // Keep a cash buffer so exits and late pace buys are never starved.
      if (Number(free - cand.stake) < 0.35 * SOL && boughtCoins.size >= 20) continue;
      orders.push({ side: 'buy', mint: cand.mint, quote_lamports: cand.stake, max_slippage_bps: 700 });
      pendingMints.add(cand.mint);
      free -= cand.stake + txFee;
      slotsFree--;
      ordersSent++;
      const c = coins.get(cand.mint);
      if (c) c.entries++;
    }

    return orders;
  },
});
