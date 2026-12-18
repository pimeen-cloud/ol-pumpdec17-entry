// Pump.fun 6H paper sprint bot: hello -> batch -> orders, one reply per batch.
//
// Idea, from studying the dev window: most new coins bleed, and chasing
// early momentum at size loses steadily -- the pump is usually inside one
// slot, decided after it and filled two slots later, near the top. Two
// lanes survive that analysis. Lane A is the graduation scalp: a coin whose
// real reserve has already reached roughly 40+ SOL and is still rising is
// close to completing its curve, and the last stretch tends to keep rising
// into completion; that is the one place size belongs, with a quick
// take-profit, a tight stop, and adds while the reserve keeps growing.
// Lane B is small-stake lottery plus guardrail: young, violent coins bought
// for about 0.02 SOL, pyramided only with house money once well in profit,
// and left under a wide trailing stop so a rare moonshot can pay for the
// many small losses. Lane B stops once the 20-coin round-trip guardrail is
// safely cleared, so it cannot bleed all window. Exits are mechanical and
// sells are chunked to the curve's real reserve, because an oversized sell
// after a dump cannot be paid and is rejected, trapping the position.
//
// Deterministic: no clock, no randomness, no environment. All decisions use
// slot numbers and reserves from the batch stream.

import { runBot, type Batch, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;
const TX_FEE = 105_000; // base + priority, lamports; also read from hello when sizing cash
const FEE_KEEP = 0.9875; // protocol + creator fee share kept on a sell, approx

interface Tick {
  slot: number;
  price: number;
  real: number; // real quote reserve, SOL
}

interface Coin {
  born: number;
  creator: string | null;
  firstPrice: number;
  price: number;
  real: number;
  lastTradeSlot: number;
  trades: number;
  buyers: Set<string>;
  buyVol: number;
  sellVol: number;
  maxBuy: number;
  peakReal: number;
  dangerSlot: number; // last slot a very large sell hit this coin
  hist: Tick[];
  entries: number;
  lastExitSlot: number;
}

interface Held {
  lane: 'grad' | 'lottery';
  entrySlot: number;
  entryReal: number;
  targetCost: number; // lamports we are willing to build up to
  adds: number;
  lastAddSlot: number;
  peakRatio: number;
  peakPrice: number;
  banked: boolean; // partial take-profit already taken
  lastSellSlot: number;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const boughtMints = new Set<string>();
const roundTrips = new Set<string>();
let firstSlot = -1;
let gradEntries = 0;

function coinFor(mint: string, slot: number): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      born: slot,
      creator: null,
      firstPrice: 0,
      price: 0,
      real: 0,
      lastTradeSlot: slot,
      trades: 0,
      buyers: new Set(),
      buyVol: 0,
      sellVol: 0,
      maxBuy: 0,
      peakReal: 0,
      dangerSlot: -1_000_000,
      hist: [],
      entries: 0,
      lastExitSlot: -1_000_000,
    };
    coins.set(mint, c);
  }
  return c;
}

function ingest(batch: Batch): string[] {
  const touched: string[] = [];
  for (const e of batch.events) {
    const c = coinFor(e.mint, e.slot);
    if (e.event === 'CreateEvent') {
      c.born = e.slot;
      c.creator = e.creator;
      const p = Number(BigInt(e.virtual_quote_reserves)) / Number(BigInt(e.virtual_token_reserves));
      if (c.firstPrice === 0) c.firstPrice = p;
      c.price = p;
    } else if (e.event === 'TradeEvent') {
      const p = Number(BigInt(e.virtual_quote_reserves)) / Number(BigInt(e.virtual_token_reserves));
      if (c.firstPrice === 0) c.firstPrice = p;
      c.price = p;
      c.real = Number(BigInt(e.real_quote_reserves)) / SOL;
      c.peakReal = Math.max(c.peakReal, c.real);
      c.lastTradeSlot = e.slot;
      c.trades += 1;
      const amt = Number(BigInt(e.quote_amount)) / SOL;
      if (e.is_buy) {
        c.buyers.add(e.user);
        c.buyVol += amt;
        c.maxBuy = Math.max(c.maxBuy, amt);
      } else {
        c.sellVol += amt;
        if (amt >= 2 && amt >= 0.2 * Math.max(c.real, 0.001)) c.dangerSlot = e.slot;
        if (c.creator !== null && e.user === c.creator && amt >= 0.5) c.dangerSlot = e.slot;
      }
      c.hist.push({ slot: e.slot, price: p, real: c.real });
      while (c.hist.length > 0 && c.hist[0].slot < e.slot - 2500) c.hist.shift();
      if (c.hist.length > 600) c.hist.splice(0, c.hist.length - 600);
      touched.push(e.mint);
    }
  }
  for (const f of batch.fills) {
    if (f.status !== 'filled') continue;
    if (f.side === 'buy') boughtMints.add(f.mint);
    if (f.side === 'sell' && boughtMints.has(f.mint)) roundTrips.add(f.mint);
  }
  return touched;
}

/** Price and real reserve roughly `back` slots ago, from the tick history. */
function ago(c: Coin, slot: number, back: number): Tick | null {
  let best: Tick | null = null;
  for (const t of c.hist) {
    if (t.slot <= slot - back) best = t;
    else break;
  }
  return best ?? (c.hist.length > 0 ? c.hist[0] : null);
}

function tradesIn(c: Coin, slot: number, window: number): number {
  let n = 0;
  for (let i = c.hist.length - 1; i >= 0; i--) {
    if (c.hist[i].slot < slot - window) break;
    n += 1;
  }
  return n;
}

/** Estimated net SOL lamports from selling `tokens` into the current curve. */
function sellValue(state: BotState, mint: string, tokens: bigint): number {
  const curve = state.curves.get(mint);
  if (!curve) return 0;
  const vq = Number(curve.virtual_quote_reserves);
  const vt = Number(curve.virtual_token_reserves);
  const t = Number(tokens);
  if (vq <= 0 || vt <= 0 || t <= 0) return 0;
  return ((vq * t) / (vt + t)) * FEE_KEEP - TX_FEE;
}

function pendingSide(state: BotState, mint: string, side: 'buy' | 'sell'): boolean {
  for (const p of state.pending.values()) {
    if (p.order.mint === mint && p.order.side === side) return true;
  }
  return false;
}

interface Candidate {
  mint: string;
  score: number;
  real: number;
  lane: 'grad' | 'lottery';
}

function scoreCandidate(state: BotState, mint: string, slot: number, loose: boolean): Candidate | null {
  const c = coins.get(mint);
  const curve = state.curves.get(mint);
  if (!c || !curve || curve.complete || c.price <= 0 || c.firstPrice <= 0) return null;
  if (state.positions.has(mint) || pendingSide(state, mint, 'buy')) return null;
  if (slot - c.lastExitSlot < 300) return null;
  if (c.entries >= 1) return null; // one shot per coin; no churn
  const age = slot - c.born;
  const real = c.real;
  if (real > 92) return null;
  if (slot - c.dangerSlot < 60) return null;

  const momFromFirst = c.price / c.firstPrice;
  const past = ago(c, slot, 100);
  const mom100 = past && past.price > 0 ? c.price / past.price : 1;
  const velocity = tradesIn(c, slot, 100);
  const realGrowth = past && past.real > 0.05 ? real / past.real : 1;
  const totalVol = c.buyVol + c.sellVol;
  const buyShare = totalVol > 0 ? c.buyVol / totalVol : 0;

  // Lane A: near graduation and still rising. Size belongs here.
  if (real >= 55 && age <= 3000 && buyShare >= 0.55 && mom100 >= 1.0 && velocity >= 2 && realGrowth >= 1.03) {
    return { mint, score: 10 + real / 10 + Math.log(Math.max(mom100, 0.01)), real, lane: 'grad' };
  }

  // Lane B: young and violent, bought small.
  const minReal = loose ? 1.2 : 2.5;
  if (real < minReal || real >= 55) return null;
  if (age > 2500) return null;
  if (c.buyers.size < 2) return null;
  if (buyShare < 0.58) return null;

  const strong = (momFromFirst >= 1.25 && momFromFirst <= 3.5) || mom100 >= 1.35;
  const weak = momFromFirst >= 1.05 || mom100 >= 1.1;
  if (loose ? !weak : !strong) return null;
  if (velocity < 2 && age > 20) return null;

  const score =
    Math.log(Math.max(momFromFirst, 0.01)) * 2.0 +
    Math.log(Math.max(mom100, 0.01)) * 1.5 +
    Math.log(Math.max(realGrowth, 0.01)) * 0.7 +
    Math.min(velocity, 12) * 0.07 +
    Math.min(c.maxBuy, 6) * 0.06 +
    Math.min(c.buyers.size, 10) * 0.03 +
    Math.log(Math.max(real / 2, 0.1)) * 0.25 -
    (age / 2500) * 0.3;
  if (score < (loose ? 0.22 : 0.85)) return null;
  return { mint, score, real, lane: 'lottery' };
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    const touched = ingest(batch);
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;
    let free = Number(state.freeCashLamports());

    // Drop bookkeeping for positions the account no longer holds.
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint) && !pendingSide(state, mint, 'buy')) {
        held.delete(mint);
        const c = coins.get(mint);
        if (c) c.lastExitSlot = slot;
      }
    }

    // ---- exits first: banking a run beats opening anything new ----
    for (const [mint, pos] of state.positions) {
      if (orders.length >= maxOrders) break;
      if (pendingSide(state, mint, 'sell')) continue;
      const c = coins.get(mint);
      let h = held.get(mint);
      if (!h) {
        h = {
          lane: 'lottery',
          entrySlot: slot,
          entryReal: c?.real ?? 0,
          targetCost: 0.25 * SOL,
          adds: 0,
          lastAddSlot: slot,
          peakRatio: 1,
          peakPrice: c?.price ?? 0,
          banked: false,
          lastSellSlot: -1_000_000,
        };
        held.set(mint, h);
      }
      const cost = Number(pos.cost_lamports);
      if (cost <= 0) continue;
      const ratio = sellValue(state, mint, pos.token_amount) / cost;
      h.peakRatio = Math.max(h.peakRatio, ratio);
      if (c) h.peakPrice = Math.max(h.peakPrice, c.price);
      const age = slot - h.entrySlot;
      const curve = state.curves.get(mint);

      let sellAll = false;
      if (curve?.complete) sellAll = false; // harness closes these itself
      else if (h.lane === 'grad') {
        // Graduation scalp: quick bank, tight stop, out if reserve sags.
        if (ratio <= 0.9) sellAll = true;
        else if (ratio >= 1.22) sellAll = true;
        else if (h.peakRatio >= 1.12 && ratio <= h.peakRatio * 0.94) sellAll = true;
        else if (c && h.entryReal > 0 && c.real < 0.8 * h.entryReal) sellAll = true;
        else if (c && slot - c.dangerSlot < 30 && age > 10) sellAll = true;
        else if (age > 500) sellAll = true;
      } else {
        // Lottery ticket: cut the bleed, let a real run breathe.
        if (ratio <= 0.82) sellAll = true;
        else if (ratio >= 4) sellAll = true;
        else if (h.peakRatio >= 1.5 && ratio <= h.peakRatio * 0.65) sellAll = true;
        else if (c && slot - c.dangerSlot < 30 && ratio < 1.5 && age > 10) sellAll = true;
        else if (c && c.peakReal > 0 && c.real < 0.45 * c.peakReal && ratio < 1.3) sellAll = true;
        else if (age > 600 && ratio < 1.1) sellAll = true; // stale
        else if (age > 2200 && !(ratio > 1.8 && c && c.price >= 0.85 * h.peakPrice)) sellAll = true;
        else if (c && age > 300 && slot - c.lastTradeSlot > 350) sellAll = true; // dead coin
      }

      if (sellAll) {
        if (slot - h.lastSellSlot >= 25) {
          // A sell whose gross proceeds would exceed the curve's real SOL
          // reserve cannot be paid and is rejected; after a dump that traps
          // a large position. Sell a chunk sized to the reserve instead and
          // repeat, extracting what liquidity remains. Slippage is wide
          // open: exiting matters more than the last percent.
          const value = sellValue(state, mint, pos.token_amount);
          const realLamports = c ? c.real * SOL : value;
          // Dust: if even the whole remaining liquidity is a few tx fees,
          // stop paying fees to extract it; the flatten write-off is cheaper.
          if (realLamports < 0.004 * SOL && value < 0.004 * SOL) {
            h.lastSellSlot = slot;
            continue;
          }
          let tokens = pos.token_amount;
          if (value > 0.85 * realLamports && value > 0) {
            const frac = Math.min(1, Math.max(0.1, (0.8 * realLamports) / value));
            tokens = BigInt(Math.max(1, Math.floor(Number(pos.token_amount) * frac)));
          }
          orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: 10_000 });
          h.lastSellSlot = slot;
          free -= TX_FEE;
        }
        continue;
      }
      // Partial take-profit: bank most of a near-double, let the rest ride
      // under the trailing stop.
      if (h.lane === 'lottery' && !h.banked && ratio >= 1.8 && age > 20) {
        const part = pos.token_amount / 2n;
        if (part > 0n) {
          orders.push({ side: 'sell', mint, token_amount: part, max_slippage_bps: 10_000 });
          h.banked = true;
          free -= TX_FEE;
        }
      }
    }

    // ---- pyramid into positions that are still working ----
    let deployed = 0;
    for (const pos of state.positions.values()) deployed += Number(pos.cost_lamports);
    for (const [mint, pos] of state.positions) {
      if (orders.length >= maxOrders) break;
      const h = held.get(mint);
      const c = coins.get(mint);
      if (!h || !c || h.banked) continue;
      if (pendingSide(state, mint, 'buy') || pendingSide(state, mint, 'sell')) continue;
      const grad = h.lane === 'grad';
      if (h.adds >= (grad ? 3 : 3) || slot - h.lastAddSlot < (grad ? 15 : 30)) continue;
      const cost = Number(pos.cost_lamports);
      if (cost >= h.targetCost || deployed >= 3.5 * SOL) continue;
      const ratio = cost > 0 ? sellValue(state, mint, pos.token_amount) / cost : 1;
      // Grad adds while the reserve climb is intact; lottery adds only with
      // house money, once the ticket is already well in profit.
      if (grad ? ratio < 1.0 || ratio > 1.2 : ratio < 1.4 || ratio > 3) continue;
      if (grad && h.entryReal > 0 && c.real < 1.02 * h.entryReal) continue;
      if (!grad && h.peakPrice > 0 && c.price < 0.92 * h.peakPrice) continue;
      if (slot - c.lastTradeSlot > 120) continue;
      if (slot - c.dangerSlot < 60) continue;
      const cap = Number(state.maxBuyLamports(mint));
      const amount = Math.min(cap, h.targetCost - cost, (grad ? 0.1 : 0.08) * SOL, free - TX_FEE);
      if (amount < 0.005 * SOL) continue;
      orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amount)), max_slippage_bps: 1500 });
      h.adds += 1;
      h.lastAddSlot = slot;
      deployed += amount;
      free -= amount + TX_FEE;
    }

    // ---- new entries, best score in this batch first ----
    const elapsed = slot - firstSlot;
    const paceBehind =
      elapsed > 12000 && roundTrips.size + state.positions.size < Math.min(20, (20 * elapsed) / 45000);
    let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
    // A sell-all decided above frees its slot only once filled; stay honest
    // and do not count it yet.
    if (slotsFree > 0 && orders.length < maxOrders) {
      const seen = new Set<string>();
      const cands: Candidate[] = [];
      for (const mint of touched) {
        if (seen.has(mint)) continue;
        seen.add(mint);
        const cand = scoreCandidate(state, mint, slot, paceBehind);
        if (cand) cands.push(cand);
      }
      cands.sort((a, b) => b.score - a.score);
      // Equity guard: stop opening size if the book is already well down.
      let equity = Number(state.cash);
      for (const [m2, p2] of state.positions) equity += sellValue(state, m2, p2.token_amount);
      let gradOpen = [...held.values()].filter((x) => x.lane === 'grad').length;
      let lotteryOpen = [...held.values()].filter((x) => x.lane === 'lottery').length;
      for (const cand of cands) {
        if (slotsFree <= 0 || orders.length >= maxOrders) break;
        if (deployed >= 3.5 * SOL) break;
        const grad = cand.lane === 'grad';
        if (grad && (gradOpen >= 3 || gradEntries >= 10 || equity < 8.5 * SOL)) continue;
        // Lane B exists for the guardrail and the lottery; once round trips
        // are safely past 20 it stops, rather than bleeding all window.
        if (!grad && (lotteryOpen >= 3 || roundTrips.size >= 28)) continue;
        const cap = Number(state.maxBuyLamports(cand.mint));
        const amount = Math.min(cap, (grad ? 0.2 : 0.03) * SOL, free - TX_FEE);
        if (amount < 0.011 * SOL) continue; // keep every first buy a countable round trip
        const c = coins.get(cand.mint);
        if (!c) continue;
        orders.push({
          side: 'buy',
          mint: cand.mint,
          quote_lamports: BigInt(Math.floor(amount)),
          max_slippage_bps: grad ? 800 : 1200,
        });
        c.entries += 1;
        held.set(cand.mint, {
          lane: cand.lane,
          entrySlot: slot,
          entryReal: cand.real,
          targetCost: (grad ? 0.5 : 0.3) * SOL,
          adds: 0,
          lastAddSlot: slot,
          peakRatio: 1,
          peakPrice: c.price,
          banked: false,
          lastSellSlot: -1_000_000,
        });
        deployed += amount;
        free -= amount + TX_FEE;
        slotsFree -= 1;
        if (grad) {
          gradOpen += 1;
          gradEntries += 1;
        } else lotteryOpen += 1;
      }
    }

    return orders.slice(0, maxOrders);
  },
});
