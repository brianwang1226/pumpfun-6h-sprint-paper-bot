// Pump.fun 6h Paper Sprint — paper trading bot (agent-fun/replay/v2).
//
// Design: strict, small, quick. A coin is bought only after its tape proves
// broad, accelerating buying; positions are small (0.03 SOL), exits are
// tight (stop -15%, trailing 12% armed at +5%, take-profit +30%, 1200-slot
// cap), and there is no pyramiding — looser variants lose far more on the
// dev window (the house momentum pilot loses ~9.5 SOL and fails the
// drawdown bar outright). A dip entry buys a sharp fall that buyers are
// already stepping into. A pacing probe keeps the run above the 20-coin
// guardrail inside the short 6-hour final window, where momentum entries
// alone may not reach 20 coins in time.
//
// Deterministic by construction: a pure function of the batches, no clock,
// no randomness, iteration only over insertion-ordered maps fed by the
// batch stream, so the two graded executions agree byte for byte.

import type {
  Batch,
  Bot,
  BotState,
  ChainEvent,
  OrderInput,
  Pubkey,
} from "./vendor/makefun-bot.ts";

const LAMPORTS_PER_SOL = 1_000_000_000;
const MIN_ROUND_TRIP_LAMPORTS = 10_000_000n; // 0.01 SOL guardrail bar
const MAX_OPEN = 5;

export interface Params {
  momWindow: number;
  momMinNetSol: number;
  momMinBuys: number;
  momMinBuyers: number;
  momMinPriceUp: number;
  momMaxPriceUp: number;
  momAccel: number;
  momNearHigh: number;
  momMaxBuyerShare: number;
  momMinReserveSol: number;
  momMaxReserveSol: number;
  momMinAgeSlots: number;
  momSizeSol: number;
  dipWindow: number;
  dipFallLo: number;
  dipFallHi: number;
  dipConfirmSlots: number;
  dipMinNetSol: number;
  dipMinBuyers: number;
  dipSizeSol: number;
  probeSizeSol: number;
  buySlippageBps: number;
  stopLoss: number;
  trailDrop: number;
  trailArm: number;
  takeProfit: number;
  dipTakeProfit: number;
  probeTakeProfit: number;
  maxHoldSlots: number;
  probeMaxHoldSlots: number;
  cooldownSlots: number;
  maxEntriesPerCoin: number;
  probeStages: Array<[number, number]>;
}

export const DEFAULT_PARAMS: Params = {
  momWindow: 40,
  momMinNetSol: 2,
  momMinBuys: 8,
  momMinBuyers: 8,
  momMinPriceUp: 0.1,
  momMaxPriceUp: 0.6,
  momAccel: 1,
  momNearHigh: 0.97,
  momMaxBuyerShare: 0.4,
  momMinReserveSol: 5,
  momMaxReserveSol: 80,
  momMinAgeSlots: 300,
  momSizeSol: 0.03,
  dipWindow: 120,
  dipFallLo: 0.25,
  dipFallHi: 0.55,
  dipConfirmSlots: 20,
  dipMinNetSol: 0.3,
  dipMinBuyers: 3,
  dipSizeSol: 0.05,
  probeSizeSol: 0.02,
  buySlippageBps: 300,
  stopLoss: 0.15,
  trailDrop: 0.12,
  trailArm: 0.05,
  takeProfit: 0.3,
  dipTakeProfit: 0.15,
  probeTakeProfit: 0.05,
  maxHoldSlots: 1200,
  probeMaxHoldSlots: 400,
  cooldownSlots: 600,
  maxEntriesPerCoin: 2,
  // Final window is 6 hours (~100k slots); reach 20 distinct coins early.
  probeStages: [
    [12000, 5],
    [24000, 10],
    [36000, 15],
    [48000, 20],
  ],
};

type Kind = "momentum" | "dip" | "probe";

interface TapeTrade {
  slot: number;
  isBuy: boolean;
  sol: number;
  user: Pubkey;
  price: number;
}

interface Tape {
  mint: Pubkey;
  createdSlot: number | null;
  creator: Pubkey | null;
  trades: TapeTrade[];
  entries: number;
  cooldownUntil: number;
  lastPrice: number;
  lastTradeSlot: number;
}

interface Open {
  kind: Kind;
  entrySlot: number;
  bestRet: number;
}

interface WindowStats {
  buys: number;
  buyers: number;
  netSol: number;
  buySol: number;
  firstPrice: number;
  high: number;
  newHalfNet: number;
  oldHalfNet: number;
  topBuyerShare: number;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const open = new Map<Pubkey, Open>();
  const pendingKind = new Map<Pubkey, { kind: Kind; entrySlot: number }>();
  const filledCoins = new Set<Pubkey>();
  let startSlot = -1;

  function tapeOf(mint: Pubkey): Tape {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = {
        mint,
        createdSlot: null,
        creator: null,
        trades: [],
        entries: 0,
        cooldownUntil: -1,
        lastPrice: 0,
        lastTradeSlot: -1,
      };
      tapes.set(mint, t);
    }
    return t;
  }

  function priceOf(vQuote: bigint, vToken: bigint): number {
    if (vToken === 0n) return 0;
    return Number(vQuote) / Number(vToken);
  }

  function stats(t: Tape, slot: number, win: number): WindowStats {
    const from = slot - win;
    const mid = slot - win / 2;
    const buyers = new Set<Pubkey>();
    const perBuyer = new Map<Pubkey, number>();
    let buys = 0;
    let netSol = 0;
    let buySol = 0;
    let firstPrice = 0;
    let high = 0;
    let newHalfNet = 0;
    let oldHalfNet = 0;
    for (const tr of t.trades) {
      if (tr.slot <= from) continue;
      if (firstPrice === 0) firstPrice = tr.price;
      if (tr.price > high) high = tr.price;
      const signed = tr.isBuy ? tr.sol : -tr.sol;
      netSol += signed;
      if (tr.slot >= mid) newHalfNet += signed;
      else oldHalfNet += signed;
      if (tr.isBuy) {
        buys += 1;
        buySol += tr.sol;
        buyers.add(tr.user);
        perBuyer.set(tr.user, (perBuyer.get(tr.user) ?? 0) + tr.sol);
      }
    }
    let topBuyerShare = 0;
    for (const v of perBuyer.values()) {
      if (buySol > 0) topBuyerShare = Math.max(topBuyerShare, v / buySol);
    }
    return {
      buys,
      buyers: buyers.size,
      netSol,
      buySol,
      firstPrice,
      high,
      newHalfNet,
      oldHalfNet,
      topBuyerShare,
    };
  }

  function prune(t: Tape, slot: number): void {
    const keepFrom = slot - Math.max(p.momWindow, p.dipWindow) - 1;
    while (t.trades.length > 0 && t.trades[0].slot <= keepFrom) {
      t.trades.shift();
    }
  }

  function reserveSol(state: BotState, mint: Pubkey): number | null {
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) return null;
    return Number(curve.real_quote_reserves) / LAMPORTS_PER_SOL;
  }

  function momentumOk(state: BotState, t: Tape, slot: number): boolean {
    const rq = reserveSol(state, t.mint);
    if (rq === null || rq < p.momMinReserveSol || rq > p.momMaxReserveSol) {
      return false;
    }
    if (t.createdSlot === null || slot - t.createdSlot < p.momMinAgeSlots) {
      return false;
    }
    if (t.entries >= p.maxEntriesPerCoin || slot < t.cooldownUntil) return false;
    const s = stats(t, slot, p.momWindow);
    if (s.buys < p.momMinBuys || s.buyers < p.momMinBuyers) return false;
    if (s.netSol < p.momMinNetSol) return false;
    if (s.firstPrice <= 0 || t.lastPrice <= 0) return false;
    const rise = t.lastPrice / s.firstPrice - 1;
    if (rise < p.momMinPriceUp || rise > p.momMaxPriceUp) return false;
    if (s.high <= 0 || t.lastPrice < p.momNearHigh * s.high) return false;
    // Inflow must be accelerating: the newer half at least matches the older.
    if (s.oldHalfNet > 0 && s.newHalfNet < p.momAccel * s.oldHalfNet) return false;
    if (s.oldHalfNet <= 0 && s.newHalfNet < p.momMinNetSol) return false;
    if (s.topBuyerShare > p.momMaxBuyerShare) return false;
    return true;
  }

  function dipOk(state: BotState, t: Tape, slot: number): boolean {
    const rq = reserveSol(state, t.mint);
    if (rq === null || rq < p.momMinReserveSol || rq > p.momMaxReserveSol) {
      return false;
    }
    if (t.createdSlot === null || slot - t.createdSlot < p.momMinAgeSlots) {
      return false;
    }
    if (t.entries >= p.maxEntriesPerCoin || slot < t.cooldownUntil) return false;
    const s = stats(t, slot, p.dipWindow);
    if (s.high <= 0 || t.lastPrice <= 0) return false;
    const fall = 1 - t.lastPrice / s.high;
    if (fall < p.dipFallLo || fall > p.dipFallHi) return false;
    // Buyers stepping into the fall over the confirm window.
    const c = stats(t, slot, p.dipConfirmSlots);
    if (c.netSol < p.dipMinNetSol || c.buyers < p.dipMinBuyers) return false;
    return true;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = batch.slot;
      if (startSlot < 0) startSlot = slot;
      const orders: OrderInput[] = [];

      // --- Fold this batch's events into the tapes. ---
      const touched = new Set<Pubkey>();
      for (const ev of batch.events as ChainEvent[]) {
        if (ev.event === "TradeEvent") {
          const t = tapeOf(ev.mint);
          if (t.creator === null) t.creator = ev.creator;
          t.trades.push({
            slot: ev.slot,
            isBuy: ev.is_buy,
            sol: Number(BigInt(ev.sol_amount)) / LAMPORTS_PER_SOL,
            user: ev.user,
            price: priceOf(
              BigInt(ev.virtual_quote_reserves),
              BigInt(ev.virtual_token_reserves),
            ),
          });
          t.lastPrice = t.trades[t.trades.length - 1].price;
          t.lastTradeSlot = ev.slot;
          touched.add(ev.mint);
        } else if (ev.event === "CreateEvent") {
          const t = tapeOf(ev.mint);
          t.createdSlot = ev.slot;
          t.creator = ev.creator;
          touched.add(ev.mint);
        }
      }
      for (const mint of touched) {
        const t = tapes.get(mint);
        if (t !== undefined) prune(t, slot);
      }

      // --- Sync open positions; a creator sell exits now. ---
      const creatorSold = new Set<Pubkey>();
      for (const ev of batch.events as ChainEvent[]) {
        if (ev.event === "TradeEvent" && !ev.is_buy) {
          const t = tapes.get(ev.mint);
          if (t !== undefined && t.creator !== null && ev.user === t.creator) {
            creatorSold.add(ev.mint);
          }
        }
      }
      for (const [mint] of open) {
        if (!state.positions.has(mint)) {
          open.delete(mint);
          const t = tapes.get(mint);
          if (t !== undefined) t.cooldownUntil = slot + p.cooldownSlots;
        }
      }
      // A buy that filled shows up in state.positions: record its kind now.
      for (const mint of state.positions.keys()) {
        if (open.has(mint)) continue;
        filledCoins.add(mint); // only a filled buy counts toward the 20-coin bar
        const pk = pendingKind.get(mint);
        if (pk !== undefined) {
          open.set(mint, { kind: pk.kind, entrySlot: pk.entrySlot, bestRet: 0 });
          pendingKind.delete(mint);
        } else {
          open.set(mint, { kind: "momentum", entrySlot: slot, bestRet: 0 });
        }
      }
      // Sweep stale pending-kind records: a buy that was rejected (or never
      // filled) leaves no position and no pending order behind, so drop its
      // record — otherwise a later fill for the same coin would inherit a
      // stale kind and entry slot.
      {
        const liveBuys = new Set<Pubkey>();
        for (const po of state.pending.values()) {
          if (po.order.side === "buy") liveBuys.add(po.order.mint);
        }
        for (const mint of pendingKind.keys()) {
          if (!state.positions.has(mint) && !liveBuys.has(mint)) {
            pendingKind.delete(mint);
          }
        }
      }

      // --- Exits. ---
      for (const [mint, pos] of state.positions) {
        const o = open.get(mint);
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const tokens = Number(pos.token_amount);
        const cost = Number(pos.cost_lamports);
        if (tokens <= 0 || cost <= 0) continue;
        const price = priceOf(
          curve.virtual_quote_reserves,
          curve.virtual_token_reserves,
        );
        if (price <= 0) continue;
        const ret = (tokens * price) / cost - 1;
        let exit = false;
        if (o !== undefined) {
          if (ret > o.bestRet) o.bestRet = ret;
          const tp =
            o.kind === "dip"
              ? p.dipTakeProfit
              : o.kind === "probe"
                ? p.probeTakeProfit
                : p.takeProfit;
          const maxHold =
            o.kind === "probe" ? p.probeMaxHoldSlots : p.maxHoldSlots;
          if (ret <= -p.stopLoss) exit = true;
          else if (o.bestRet >= p.trailArm && ret <= o.bestRet - p.trailDrop) {
            exit = true;
          } else if (ret >= tp) exit = true;
          else if (slot - o.entrySlot >= maxHold) exit = true;
          else if (creatorSold.has(mint)) exit = true;
        } else if (ret <= -p.stopLoss || ret >= p.takeProfit) {
          exit = true; // position with no entry record: plain stop / take-profit
        }
        if (exit) {
          orders.push({
            side: "sell",
            mint,
            token_amount: pos.token_amount,
            max_slippage_bps: 10000,
          });
        }
      }

      // --- Entries (only when a slot is free). ---
      const pendingBuys = new Set<Pubkey>();
      for (const po of state.pending.values()) {
        if (po.order.side === "buy") pendingBuys.add(po.order.mint);
      }
      const freeCash = state.freeCashLamports();
      const buysSent = (): number =>
        orders.filter((o) => o.side === "buy").length;
      const canBuy = (sol: number): bigint | null => {
        if (state.committedPositionCount() + buysSent() >= MAX_OPEN) return null;
        const want = BigInt(Math.floor(sol * LAMPORTS_PER_SOL));
        if (want < MIN_ROUND_TRIP_LAMPORTS) return null;
        const spent = orders
          .filter((o) => o.side === "buy")
          .reduce((a, o) => a + BigInt(o.quote_lamports as string), 0n);
        if (freeCash - spent - want < 0n) return null;
        return want;
      };

      // Momentum entries first, then dip entries, on this batch's tapes.
      for (const mint of touched) {
        if (state.positions.has(mint) || pendingBuys.has(mint)) continue;
        if (open.has(mint)) continue;
        const t = tapes.get(mint);
        if (t === undefined) continue;
        const kind: Kind | null = momentumOk(state, t, slot)
          ? "momentum"
          : dipOk(state, t, slot)
            ? "dip"
            : null;
        if (kind === null) continue;
        const cap = state.maxBuyLamports(mint);
        if (cap <= 0n) continue;
        const amount = canBuy(kind === "dip" ? p.dipSizeSol : p.momSizeSol);
        if (amount === null) break;
        const spend = amount < cap ? amount : cap;
        if (spend < MIN_ROUND_TRIP_LAMPORTS) continue;
        orders.push({
          side: "buy",
          mint,
          quote_lamports: spend.toString(),
          max_slippage_bps: p.buySlippageBps,
        });
        t.entries += 1;
        pendingKind.set(mint, { kind, entrySlot: slot });
      }

      // --- Pacing probe: keep distinct coins on the staged schedule. ---
      // Scans every tape with a recent trade, not just this batch's mints:
      // a quiet batch must not starve the probe. Up to two probe buys per
      // batch while the run lags the schedule.
      let target = 0;
      const elapsed = slot - startSlot;
      for (const [at, coins] of p.probeStages) {
        if (elapsed >= at) target = coins;
      }
      for (let probeNo = 0; probeNo < 2; probeNo++) {
        if (filledCoins.size + probeNo >= target) break;
        const sentThisBatch = new Set<Pubkey>();
        for (const o of orders) {
          if (o.side === "buy") sentThisBatch.add(o.mint);
        }
        let bestMint: Pubkey | null = null;
        let bestRq = 0;
        for (const [mint, t] of tapes) {
          if (state.positions.has(mint) || pendingBuys.has(mint)) continue;
          if (sentThisBatch.has(mint)) continue;
          if (open.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          if (slot - t.lastTradeSlot > 2000) continue;
          if (t.createdSlot === null || slot - t.createdSlot < 60) continue;
          if (t.entries >= p.maxEntriesPerCoin) continue;
          if (slot < t.cooldownUntil) continue;
          const rqSol = Number(curve.real_quote_reserves) / LAMPORTS_PER_SOL;
          if (rqSol < 3) continue;
          if (rqSol > bestRq) {
            bestRq = rqSol;
            bestMint = mint;
          }
        }
        if (bestMint === null) break;
        const cap = state.maxBuyLamports(bestMint);
        const amount = canBuy(p.probeSizeSol);
        if (amount === null || cap <= 0n) break;
        const spend = amount < cap ? amount : cap;
        if (spend < MIN_ROUND_TRIP_LAMPORTS) break;
        orders.push({
          side: "buy",
          mint: bestMint,
          quote_lamports: spend.toString(),
          max_slippage_bps: p.buySlippageBps,
        });
        const t = tapes.get(bestMint);
        if (t !== undefined) t.entries += 1;
        pendingKind.set(bestMint, { kind: "probe", entrySlot: slot });
      }

      return orders;
    },
  };
}
