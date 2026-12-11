// Pump.fun 6h paper sprint bot (agent-fun/replay/v2).
//
// Shape of the problem: 10 SOL paper capital, at most 5 open positions, a
// buy may spend at most 1% of a coin's real SOL reserve per reply, fills
// land 2 slots after the decision, curve fees run ~1.25% a side plus a
// fixed tx fee per order, and ~2% of orders fail outright. The guardrail
// is a >= 0.01 SOL round trip on at least 20 distinct coins with max
// drawdown <= 50%; prizes need net PnL > 0. The final window is six fresh
// hours, so the design favours simple, robust filters and small size over
// anything tuned tightly to the dev sample.
//
// Two tiers:
//   * Main tier — early survivors. Most launches die in minutes; the few
//     still standing a few slots after creation, with a real crowd buying
//     and the price already lifting but not yet vertical, occasionally run
//     several multiples. Buy small, cut fast, bank half of a runner, trail
//     the rest, and be out in about a minute either way.
//   * Qualifier tier — insurance for the 20-coin guardrail. If round trips
//     are behind schedule, tiny round trips on the most liquid calm curves
//     top the distinct-coin count up at roughly the round-trip fee.
//
// Deterministic: no clock, no environment, no randomness, no network.
// Iteration is over insertion-ordered maps fed by the batch stream, and
// ties break by mint address, so the grader's two executions agree.

import {
  LAMPORTS_PER_SOL,
  runBot,
  type Batch,
  type BotState,
  type OrderInput,
} from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// ---- main-tier entry window -------------------------------------------------
const MIN_AGE_SLOTS = 2; // let the launch dust settle first
const MAX_AGE_SLOTS = 16; // after this the launch spike is usually over
const MIN_REAL_SOL = 1.2; // 1% cap must clear the 0.01 SOL round-trip bar
const MAX_REAL_SOL = 45; // still early, not already graduated in spirit
const MIN_DEV_BUY_SOL = 0.8; // creator skin in the game at creation
const MAX_DEV_BUY_SOL = 3.5; // ...but not so much the float is rigged
const MIN_BUYERS = 6; // a crowd, not a bundle
const MAX_BUYERS = 40; // ...and not a stampede we would be chasing
const MIN_RUNUP = 0.16; // price vs create price: already lifting
const MAX_RUNUP = 0.3; // ...but not yet vertical
const FLOW_WINDOW_SLOTS = 10;
const MIN_FLOW_BUY_SOL = 1.5; // demand still arriving in the flow window
const MAX_SINGLE_SELL_SHARE = 0.2; // one dump this big vs reserve: walk away
const MAIN_STAKE_SOL = 0.06;
const MIN_BUY_SOL = 0.012;

// ---- exits ------------------------------------------------------------------
const STOP_LOSS = -0.06; // net of estimated sell fees, vs cost incl. tx fee
const BANK_AT = 0.35; // sell half here
const BANK_SHARE = 0.5;
const TRAIL_BELOW_PEAK = 0.18; // after banking, trail the rest
const HARD_TAKE_PROFIT = 1.6;
const MAX_HOLD_SLOTS = 150; // ~a minute; launch spikes play out fast
const STALE_SLOTS = 70; // no trades at all: the crowd left, so do we
const SELL_FEE_SHARE = 0.0125; // protocol + creator curve fees, approx

// ---- qualifier tier ---------------------------------------------------------
const QUALIFIER_TARGET_COINS = 26; // guardrail is 20; keep a margin
const QUALIFIER_START_SLOTS = 4_500; // ~30 min in, only if behind schedule
const QUALIFIER_STAKE_SOL = 0.012;
const QUALIFIER_MIN_REAL_SOL = 20;
const QUALIFIER_MIN_AGE_SLOTS = 300;
const QUALIFIER_MAX_DRIFT = 0.03; // calm: price barely moved over the lookback
const QUALIFIER_LOOKBACK_SLOTS = 100;
const QUALIFIER_MIN_RECENT_TRADES = 5;
const QUALIFIER_HOLD_SLOTS = 6; // in and out; it is insurance, not a trade

interface Tick {
  slot: number;
  signedSol: number; // +buy / -sell, in SOL
  price: number; // lamports per token (float), post-trade
}

interface Coin {
  mint: string;
  createdSlot: number;
  createPrice: number;
  creator: string;
  devBuySol: number;
  buyers: Set<string>;
  creatorSold: boolean;
  biggestSellShare: number;
  ticks: Tick[];
  lastTradeSlot: number;
  complete: boolean;
}

interface Held {
  kind: 'main' | 'qualifier';
  entrySlot: number; // decision slot of the buy
  banked: boolean;
  peakNetValue: number; // lamports, best estimated net sell value seen
  buyLamports: bigint;
  exiting: boolean; // full sell decided; kept until the position is gone
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const traded = new Set<string>(); // ever bought: never re-enter
const roundTripped = new Set<string>(); // distinct coins with a closed >=0.01 SOL trip
let firstSlot: number | null = null;

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

/** Estimated SOL received for selling `tokens`, net of curve + tx fees. */
function netSellValue(state: BotState, mint: string, tokens: bigint): number {
  const curve = state.curves.get(mint);
  if (!curve || tokens === 0n) return 0;
  // Constant-product output against the virtual reserves, then fees.
  const vq = Number(curve.virtual_quote_reserves);
  const vt = Number(curve.virtual_token_reserves);
  const t = Number(tokens);
  if (vq <= 0 || vt <= 0) return 0;
  const gross = (vq * t) / (vt + t);
  return gross * (1 - SELL_FEE_SHARE) - Number(state.txFeeLamports());
}

function flowSince(coin: Coin, slot: number, window: number): { buy: number; net: number } {
  let buy = 0;
  let net = 0;
  for (const tick of coin.ticks) {
    if (tick.slot <= slot - window) continue;
    net += tick.signedSol;
    if (tick.signedSol > 0) buy += tick.signedSol;
  }
  return { buy, net };
}

function observe(batch: Batch): void {
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      if (!coins.has(e.mint)) {
        coins.set(e.mint, {
          mint: e.mint,
          createdSlot: e.slot,
          createPrice: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
          creator: e.creator,
          devBuySol: 0,
          buyers: new Set(),
          creatorSold: false,
          biggestSellShare: 0,
          ticks: [],
          lastTradeSlot: e.slot,
          complete: false,
        });
      }
      continue;
    }
    if (e.event === 'CompleteEvent') {
      const coin = coins.get(e.mint);
      if (coin) coin.complete = true;
      continue;
    }
    // TradeEvent
    let coin = coins.get(e.mint);
    if (!coin) {
      // First seen through a trade (created before the window): we know
      // nothing about its launch, so it can only ever be a qualifier.
      coin = {
        mint: e.mint,
        createdSlot: -1_000_000,
        createPrice: 0,
        creator: e.creator,
        devBuySol: 0,
        buyers: new Set(),
        creatorSold: false,
        biggestSellShare: 0,
        ticks: [],
        lastTradeSlot: e.slot,
        complete: false,
      };
      coins.set(e.mint, coin);
    }
    const sol = Number(BigInt(e.quote_amount)) / SOL;
    const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
    coin.ticks.push({ slot: e.slot, signedSol: e.is_buy ? sol : -sol, price });
    if (coin.ticks.length > 400) coin.ticks.splice(0, coin.ticks.length - 400);
    coin.lastTradeSlot = e.slot;
    if (e.user === coin.creator) {
      if (e.is_buy && e.slot === coin.createdSlot) coin.devBuySol += sol;
      if (!e.is_buy) coin.creatorSold = true;
    } else if (e.is_buy) {
      coin.buyers.add(e.user);
    } else {
      const realSol = Number(BigInt(e.real_quote_reserves)) / SOL;
      if (realSol > 0) coin.biggestSellShare = Math.max(coin.biggestSellShare, sol / realSol);
    }
  }
  for (const fill of batch.fills) {
    if (fill.client_id.startsWith('_')) continue;
    if (fill.status !== 'filled') {
      // A refused/failed exit must not strand the position: retry next batch.
      const h = held.get(fill.mint);
      if (h && fill.side === 'sell') h.exiting = false;
      continue;
    }
    if (fill.side === 'sell') {
      const h = held.get(fill.mint);
      if (h && h.buyLamports >= LAMPORTS_PER_SOL / 100n) roundTripped.add(fill.mint);
    }
  }
}

function mainCandidate(state: BotState, coin: Coin, slot: number): number | null {
  const age = slot - coin.createdSlot;
  if (age < MIN_AGE_SLOTS || age > MAX_AGE_SLOTS) return null;
  if (coin.complete || coin.creatorSold || traded.has(coin.mint)) return null;
  if (coin.devBuySol < MIN_DEV_BUY_SOL || coin.devBuySol > MAX_DEV_BUY_SOL) return null;
  if (coin.buyers.size < MIN_BUYERS || coin.buyers.size > MAX_BUYERS) return null;
  if (coin.biggestSellShare > MAX_SINGLE_SELL_SHARE) return null;
  const curve = state.curves.get(coin.mint);
  if (!curve || curve.complete || coin.createPrice <= 0) return null;
  const realSol = Number(curve.real_quote_reserves) / SOL;
  if (realSol < MIN_REAL_SOL || realSol > MAX_REAL_SOL) return null;
  const runup = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves) / coin.createPrice - 1;
  if (runup < MIN_RUNUP || runup > MAX_RUNUP) return null;
  const flow = flowSince(coin, slot, FLOW_WINDOW_SLOTS);
  if (flow.net <= 0 || flow.buy < MIN_FLOW_BUY_SOL) return null;
  // Rank by fresh demand per unit of reserve; ties break by mint upstream.
  return flow.buy / Math.max(realSol, 1);
}

function qualifierCandidate(state: BotState, coin: Coin, slot: number): number | null {
  if (coin.complete || coin.creatorSold || traded.has(coin.mint)) return null;
  if (slot - coin.createdSlot < QUALIFIER_MIN_AGE_SLOTS) return null;
  const curve = state.curves.get(coin.mint);
  if (!curve || curve.complete) return null;
  const realSol = Number(curve.real_quote_reserves) / SOL;
  if (realSol < QUALIFIER_MIN_REAL_SOL) return null;
  const recent = coin.ticks.filter((t) => t.slot > slot - QUALIFIER_LOOKBACK_SLOTS);
  if (recent.length < QUALIFIER_MIN_RECENT_TRADES) return null;
  const now = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
  const then = recent[0].price;
  if (then <= 0 || Math.abs(now / then - 1) > QUALIFIER_MAX_DRIFT) return null;
  return realSol; // most liquid first
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstSlot === null) firstSlot = slot;
    observe(batch);
    const orders: OrderInput[] = [];
    const caps = state.hello.caps;
    const tx = state.txFeeLamports();
    let free = state.freeCashLamports();
    const pendingSell = new Set<string>();
    const pendingBuy = new Set<string>();
    for (const p of state.pending.values()) {
      (p.order.side === 'sell' ? pendingSell : pendingBuy).add(p.order.mint);
    }

    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint) && !pendingBuy.has(mint) && !pendingSell.has(mint)) {
        held.delete(mint);
      }
    }

    // ---- exits first: freeing a slot beats opening a new one -------------
    for (const [mint, position] of state.positions) {
      const h = held.get(mint);
      if (!h || h.exiting || pendingSell.has(mint)) continue;
      const coin = coins.get(mint);
      const netValue = netSellValue(state, mint, position.token_amount);
      if (netValue > h.peakNetValue) h.peakNetValue = netValue;
      const cost = Number(position.cost_lamports) + Number(tx);
      const pnl = cost > 0 ? netValue / cost - 1 : 0;
      const age = slot - h.entrySlot;
      let sellShare = 0;
      if (h.kind === 'qualifier') {
        if (age >= QUALIFIER_HOLD_SLOTS) sellShare = 1;
      } else if (pnl <= STOP_LOSS || pnl >= HARD_TAKE_PROFIT) {
        sellShare = 1;
      } else if (!h.banked && pnl >= BANK_AT) {
        sellShare = BANK_SHARE;
      } else if (h.banked && h.peakNetValue > 0 && netValue <= h.peakNetValue * (1 - TRAIL_BELOW_PEAK)) {
        sellShare = 1;
      } else if (age >= MAX_HOLD_SLOTS) {
        sellShare = 1;
      } else if (coin && slot - coin.lastTradeSlot >= STALE_SLOTS && age >= STALE_SLOTS) {
        sellShare = 1;
      }
      if (sellShare <= 0 || orders.length >= caps.max_orders_per_batch) continue;
      const tokens =
        sellShare >= 1
          ? position.token_amount
          : (position.token_amount * BigInt(Math.round(sellShare * 100))) / 100n;
      if (tokens === 0n) continue;
      orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: 3000 });
      if (sellShare < 1) h.banked = true;
      else h.exiting = true;
      free -= tx;
    }

    // ---- entries ----------------------------------------------------------
    let slotsFree = caps.max_open_positions - state.committedPositionCount();
    const touchedThisBatch = new Set<string>();
    for (const e of batch.events) touchedThisBatch.add(e.mint);

    const mains: { mint: string; score: number }[] = [];
    for (const mint of touchedThisBatch) {
      const coin = coins.get(mint);
      if (!coin || held.has(mint) || pendingBuy.has(mint)) continue;
      const score = mainCandidate(state, coin, slot);
      if (score !== null) mains.push({ mint, score });
    }
    mains.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

    for (const { mint } of mains) {
      if (slotsFree <= 0 || orders.length >= caps.max_orders_per_batch) break;
      const cap = state.maxBuyLamports(mint);
      const stake = BigInt(Math.round(MAIN_STAKE_SOL * SOL));
      const amount = cap < stake ? cap : stake;
      if (amount < BigInt(Math.round(MIN_BUY_SOL * SOL))) continue;
      if (free < amount + tx) continue;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: 1500 });
      held.set(mint, { kind: 'main', entrySlot: slot, banked: false, peakNetValue: 0, buyLamports: amount, exiting: false });
      traded.add(mint);
      free -= amount + tx;
      slotsFree -= 1;
    }

    // Qualifier tier: only when behind schedule, and always leave one
    // position slot in reserve for a main-tier entry.
    const behind =
      slot - (firstSlot ?? slot) >= QUALIFIER_START_SLOTS &&
      roundTripped.size + held.size < QUALIFIER_TARGET_COINS;
    if (behind && slotsFree >= 2 && orders.length < caps.max_orders_per_batch) {
      let best: { mint: string; score: number } | null = null;
      for (const coin of coins.values()) {
        if (held.has(coin.mint) || pendingBuy.has(coin.mint)) continue;
        const score = qualifierCandidate(state, coin, slot);
        if (score === null) continue;
        if (!best || score > best.score || (score === best.score && coin.mint < best.mint)) {
          best = { mint: coin.mint, score };
        }
      }
      if (best) {
        const cap = state.maxBuyLamports(best.mint);
        const stake = BigInt(Math.round(QUALIFIER_STAKE_SOL * SOL));
        const amount = cap < stake ? cap : stake;
        if (amount >= LAMPORTS_PER_SOL / 100n && free >= amount + tx) {
          orders.push({ side: 'buy', mint: best.mint, quote_lamports: amount, max_slippage_bps: 1000 });
          held.set(best.mint, {
            kind: 'qualifier',
            entrySlot: slot,
            banked: false,
            peakNetValue: 0,
            buyLamports: amount,
            exiting: false,
          });
          traded.add(best.mint);
          free -= amount + tx;
          slotsFree -= 1;
        }
      }
    }

    return orders;
  },
});
