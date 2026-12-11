// Pump.fun 6h Paper Sprint bot: buy the pullback, exit on rules.
//
// Speaks agent-fun/replay/v2 on stdin (hello, batch, done) and answers
// exactly one reply per batch on stdout. Node 22 erasable TypeScript,
// standard library only, fully deterministic: every decision is a pure
// function of the messages seen, so two replays of the same feed agree
// byte for byte. No clock, no environment, no randomness.
//
// The play, in one sentence: let a new coin prove it can run (its price
// climbs at least 1.3x above creation), then buy the dip once it has
// given back at least 15% from its peak while still holding above its
// creation price, and leave on a fixed take-profit, a fixed stop-loss,
// or a fixed hold limit — buying the dip after a proven run-up costs
// less than chasing the top, and a dead position parked in slots costs
// more than a small loss.
//
// Rules it keeps:
//   - One buy spends at most 0.08 SOL, at most 1% of the mint's real SOL
//     reserve (the harness cap), and at least 0.01 SOL so the round trip
//     counts toward the 20-mint guardrail. One buy per mint, ever.
//   - A coin becomes buyable only after at least 4 trades, a peak price
//     at least 1.3x its creation price, a pullback to at most 0.85x of
//     that peak, a current price still at least 1.05x creation, and at
//     least 0.15 SOL of real reserves in its curve.
//   - A held position is sold in full when its price reaches 1.25x the
//     entry price, falls to 0.85x the entry price, or has been held more
//     than 2500 slots. Sells never re-enter the same mint.
//   - At most 5 open positions (the harness cap); a buy is skipped while
//     the slots are full, and free cash must cover the buy plus tx fees.
//   - Prices are virtual quote reserves over virtual token reserves,
//     compared by bigint cross-multiplication so no floats ever decide.
//   - Orders carry 1000 bps max slippage. Diagnostics go to stderr only;
//     stdout carries replies and nothing else.
import { createInterface } from "node:readline";

const SOL = 1_000_000_000n;
const STAKE = (SOL * 8n) / 100n; // 0.08 SOL per coin
const MIN_BUY = SOL / 100n; // 0.01 SOL: a round trip counts
const MIN_REAL = (SOL * 15n) / 100n; // 0.15 SOL of real reserves
const MIN_TRADES = 4;
const BUY_SLIPPAGE = 1000;
const SELL_SLIPPAGE = 1000;
const MAX_HOLD = 2500;
// Run-up proof: peak price at least 13/10 of the creation price.
const RUNUP_NUM = 13n;
const RUNUP_DEN = 10n;
// Pullback: current price at most 17/20 of the peak price.
const DIP_NUM = 17n;
const DIP_DEN = 20n;
// Still alive: current price at least 21/20 of the creation price.
const ALIVE_NUM = 21n;
const ALIVE_DEN = 20n;
// Take profit: price at least 5/4 of the entry price.
const TAKE_NUM = 5n;
const TAKE_DEN = 4n;
// Stop loss: price at most 17/20 of the entry price.
const STOP_NUM = 17n;
const STOP_DEN = 20n;

const MINT_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

interface MintState {
  mint: string;
  createdSlot: number | null;
  firstQ: bigint;
  firstT: bigint;
  peakQ: bigint;
  peakT: bigint;
  vQ: bigint;
  vT: bigint;
  realQ: bigint;
  trades: number;
  complete: boolean;
  decided: boolean;
  entryQ: bigint;
  entryT: bigint;
  buySlot: number;
}

interface Position {
  tokens: bigint;
  cost: bigint;
}

interface PendingOrder {
  side: "buy" | "sell";
  mint: string;
  amount: bigint;
}

const states = new Map<string, MintState>();
const holdings = new Map<string, Position>();
const inflight = new Map<string, PendingOrder>();
const exiting = new Set<string>();
let cash = 0n;
let feePerTx = 0n;
let maxOpen = 5;
let maxOrders = 16;
let maxOrderBps = 100;
let nextOrder = 1;

function nextClientId(): string {
  return `o${nextOrder++}`;
}

/** priceA >= priceB * num / den, prices as (quote, token) reserve pairs. */
function atLeastRatio(
  qA: bigint,
  tA: bigint,
  qB: bigint,
  tB: bigint,
  num: bigint,
  den: bigint,
): boolean {
  if (tA <= 0n || tB <= 0n || qB <= 0n) return false;
  return qA * tB * den >= qB * tA * num;
}

/** priceA <= priceB * num / den. */
function atMostRatio(
  qA: bigint,
  tA: bigint,
  qB: bigint,
  tB: bigint,
  num: bigint,
  den: bigint,
): boolean {
  if (tA <= 0n || tB <= 0n || qB <= 0n) return false;
  return qA * tB * den <= qB * tA * num;
}

/** Why a held position should be sold now, or null to keep holding it. */
function exitKind(
  s: MintState,
  slot: number,
): "take-profit" | "stop-loss" | "stale" | null {
  if (atLeastRatio(s.vQ, s.vT, s.entryQ, s.entryT, TAKE_NUM, TAKE_DEN))
    return "take-profit";
  if (atMostRatio(s.vQ, s.vT, s.entryQ, s.entryT, STOP_NUM, STOP_DEN))
    return "stop-loss";
  if (slot - s.buySlot > MAX_HOLD) return "stale";
  return null;
}

/** Record the current price as the peak when it beats the peak so far. */
function trackPeak(s: MintState): void {
  if (s.vT <= 0n || s.vQ <= 0n) return;
  if (s.peakT === 0n || s.vQ * s.peakT > s.peakQ * s.vT) {
    s.peakQ = s.vQ;
    s.peakT = s.vT;
  }
}

function stateFor(mint: string): MintState {
  let s = states.get(mint);
  if (s === undefined) {
    s = {
      mint,
      createdSlot: null,
      firstQ: 0n,
      firstT: 0n,
      peakQ: 0n,
      peakT: 0n,
      vQ: 0n,
      vT: 0n,
      realQ: 0n,
      trades: 0,
      complete: false,
      decided: false,
      entryQ: 0n,
      entryT: 0n,
      buySlot: 0,
    };
    states.set(mint, s);
  }
  return s;
}

function committedMints(): number {
  const mints = new Set<string>(holdings.keys());
  for (const p of inflight.values()) if (p.side === "buy") mints.add(p.mint);
  return mints.size;
}

function spendable(): bigint {
  let free = cash;
  for (const p of inflight.values()) {
    free -= feePerTx;
    if (p.side === "buy") free -= p.amount;
  }
  return free;
}

interface OutOrder {
  side: "buy" | "sell";
  client_id: string;
  mint: string;
  quote_lamports?: string;
  token_amount?: string;
  max_slippage_bps: number;
}

/** Pending orders resolve; a filled sell frees its mint from the exit set. */
function applyFills(batch: any): void {
  for (const f of batch.fills ?? []) {
    const p = inflight.get(f.client_id);
    if (p !== undefined) {
      inflight.delete(f.client_id);
      if (p.side === "sell") exiting.delete(p.mint);
    }
  }
}

/** Cash and positions as of this batch. */
function applyAccount(batch: any): void {
  cash = BigInt(batch.account.cash_lamports);
  holdings.clear();
  for (const pos of batch.account.positions ?? []) {
    const tokens = BigInt(pos.token_amount);
    if (tokens > 0n) {
      holdings.set(pos.mint, {
        tokens,
        cost: BigInt(pos.cost_lamports),
      });
    }
  }
}

/** Latest reserves for held or pending mints. */
function applyMarks(batch: any): void {
  for (const m of batch.marks ?? []) {
    const s = states.get(m.mint);
    if (s === undefined) continue;
    s.vT = BigInt(m.virtual_token_reserves);
    s.vQ = BigInt(m.virtual_quote_reserves);
    s.realQ = BigInt(m.real_quote_reserves);
    trackPeak(s);
  }
}

/** Creates, trades and completions, in chain order. */
function applyEvents(batch: any): void {
  for (const e of batch.events ?? []) {
    if (e.event === "CreateEvent") {
      const s = stateFor(e.mint);
      s.createdSlot = e.slot;
      s.vT = BigInt(e.virtual_token_reserves);
      s.vQ = BigInt(e.virtual_sol_reserves);
      s.firstQ = s.vQ;
      s.firstT = s.vT;
      s.peakQ = s.vQ;
      s.peakT = s.vT;
      s.realQ = 0n;
    } else if (e.event === "TradeEvent") {
      const s = stateFor(e.mint);
      s.vT = BigInt(e.virtual_token_reserves);
      s.vQ = BigInt(e.virtual_quote_reserves);
      s.realQ = BigInt(e.real_quote_reserves);
      s.trades += 1;
      if (s.firstT === 0n) {
        s.firstQ = s.vQ;
        s.firstT = s.vT;
        s.peakQ = s.vQ;
        s.peakT = s.vT;
      }
      trackPeak(s);
    } else if (e.event === "CompleteEvent") {
      const s = stateFor(e.mint);
      s.complete = true;
      exiting.delete(e.mint);
    }
  }
}

/** Every undecided mint, checked fresh each batch. */
function canBuy(s: MintState): boolean {
  if (s.complete || s.decided) return false;
  if (s.firstT === 0n || s.peakT === 0n) return false;
  if (s.trades < MIN_TRADES) return false;
  if (s.realQ < MIN_REAL) return false;
  // Proved it can run: peak at least 1.3x creation.
  if (!atLeastRatio(s.peakQ, s.peakT, s.firstQ, s.firstT, RUNUP_NUM, RUNUP_DEN))
    return false;
  // Pulled back: now at most 0.85x of the peak.
  if (!atMostRatio(s.vQ, s.vT, s.peakQ, s.peakT, DIP_NUM, DIP_DEN)) return false;
  // Still alive: now at least 1.05x creation.
  if (!atLeastRatio(s.vQ, s.vT, s.firstQ, s.firstT, ALIVE_NUM, ALIVE_DEN))
    return false;
  return true;
}

function decide(batch: any): OutOrder[] {
  const slot: number = batch.slot;
  // Fills first, then account, marks and events.
  applyFills(batch);
  applyAccount(batch);
  applyMarks(batch);
  applyEvents(batch);

  const orders: OutOrder[] = [];
  let free = spendable();
  let slots = maxOpen - committedMints();

  // Exits first: free a slot before deciding new buys.
  for (const [mint, h] of holdings) {
    if (exiting.has(mint)) continue;
    const s = states.get(mint);
    if (s === undefined || s.entryT === 0n) continue;
    if (exitKind(s, slot) === null) continue;
    if (orders.length >= maxOrders) break;
    const id = nextClientId();
    orders.push({
      side: "sell",
      client_id: id,
      mint,
      token_amount: h.tokens.toString(),
      max_slippage_bps: SELL_SLIPPAGE,
    });
    exiting.add(mint);
    inflight.set(id, { side: "sell", mint, amount: h.tokens });
    free -= feePerTx;
  }

  // Entries: every undecided mint, in creation order (Map insertion order),
  // checked fresh each batch so a pullback that forms after creation is seen.
  for (const s of states.values()) {
    if (orders.length >= maxOrders) break;
    if (!canBuy(s)) continue;
    const cap = (s.realQ * BigInt(maxOrderBps)) / 10000n;
    if (cap < MIN_BUY) continue;
    const amount = cap < STAKE ? cap : STAKE;
    if (slots <= 0 || free < amount + feePerTx) continue;
    s.decided = true;
    const id = nextClientId();
    orders.push({
      side: "buy",
      client_id: id,
      mint: s.mint,
      quote_lamports: amount.toString(),
      max_slippage_bps: BUY_SLIPPAGE,
    });
    inflight.set(id, { side: "buy", mint: s.mint, amount });
    s.entryQ = s.vQ;
    s.entryT = s.vT;
    s.buySlot = slot;
    free -= amount + feePerTx;
    slots -= 1;
  }
  return orders;
}

async function main(): Promise<void> {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of rl) {
    if (line.trim() === "") continue;
    let msg: any;
    try {
      msg = JSON.parse(line);
    } catch {
      console.error("bad input line: not JSON");
      process.exit(1);
    }
    if (msg.type === "hello") {
      if (msg.protocol !== "agent-fun/replay/v2") {
        console.error(`unsupported protocol: ${msg.protocol}`);
        process.exit(1);
      }
      cash = BigInt(msg.capital.lamports);
      maxOpen = msg.caps.max_open_positions;
      maxOrders = msg.caps.max_orders_per_batch;
      maxOrderBps = msg.caps.max_order_bps_of_real_reserve;
      feePerTx =
        BigInt(msg.fees.base_fee_lamports) +
        BigInt(msg.fees.priority_fee_lamports);
    } else if (msg.type === "batch") {
      const orders = decide(msg);
      for (const o of orders) {
        if (!MINT_RE.test(o.mint)) {
          console.error(`bad mint in order: ${o.mint}`);
          process.exit(1);
        }
      }
      process.stdout.write(
        JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n",
      );
    } else if (msg.type === "done") {
      return;
    } else {
      console.error(`unknown message type: ${msg.type}`);
      process.exit(1);
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
