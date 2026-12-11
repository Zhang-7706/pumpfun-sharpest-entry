// Pump.fun 6h Paper Sprint bot: pullback buyer with hard exits.
//
// Reads the agent-fun/replay/v2 protocol on stdin (hello, batch, done) and
// answers exactly one reply per batch on stdout. Node 22 erasable
// TypeScript, standard library only, fully deterministic: every decision is
// a pure function of the messages seen, so the replay's two executions
// agree byte for byte. No clock, no environment, no randomness.
//
// The idea, in one sentence: wait for a new coin to prove it can run (its
// price climbs at least 1.3x above creation), then buy the pullback once
// it has given back at least 15% from its peak while still holding above
// its creation price, and get out on a fixed take-profit, a fixed
// stop-loss, or a fixed hold limit — because buying the dip after a proven
// run-up costs less than chasing the top, and a dead position parked in a
// slot costs more than a small loss.
//
// Rules it keeps:
//   - A buy spends at most 0.08 SOL, at most 1% of the mint's real SOL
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

const LAMPORTS_PER_SOL = 1_000_000_000n;
const STAKE_LAMPORTS = (LAMPORTS_PER_SOL * 8n) / 100n; // 0.08 SOL per coin
const MIN_BUY_LAMPORTS = LAMPORTS_PER_SOL / 100n; // 0.01 SOL: a round trip counts
const MIN_REAL_QUOTE_LAMPORTS = (LAMPORTS_PER_SOL * 15n) / 100n; // 0.15 SOL of real reserves
const MIN_TRADES = 4;
const BUY_SLIPPAGE_BPS = 1000;
const SELL_SLIPPAGE_BPS = 1000;
const MAX_HOLD_SLOTS = 2500;
// Run-up proof: peak price at least 13/10 of the creation price.
const PEAK_NUM = 13n;
const PEAK_DEN = 10n;
// Pullback: current price at most 17/20 of the peak price.
const DIP_NUM = 17n;
const DIP_DEN = 20n;
// Still alive: current price at least 21/20 of the creation price.
const ALIVE_NUM = 21n;
const ALIVE_DEN = 20n;
// Take profit: price at least 5/4 of the entry price.
const TP_NUM = 5n;
const TP_DEN = 4n;
// Stop loss: price at most 17/20 of the entry price.
const SL_NUM = 17n;
const SL_DEN = 20n;

const PUBKEY_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

interface Curve {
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

interface Holding {
  tokens: bigint;
  cost: bigint;
}

interface Pending {
  side: "buy" | "sell";
  mint: string;
  amount: bigint;
}

const curves = new Map<string, Curve>();
const positions = new Map<string, Holding>();
const pending = new Map<string, Pending>();
const selling = new Set<string>();
let cash = 0n;
let txFee = 0n;
let maxOpen = 5;
let maxOrdersPerBatch = 16;
let maxOrderBps = 100;
let nextId = 1;

function clientId(): string {
  return `o${nextId++}`;
}

/** priceA >= priceB * num / den, with prices as (quote, token) reserve pairs. */
function priceAtLeast(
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
function priceAtMost(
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
function exitReason(c: Curve, slot: number): "take-profit" | "stop-loss" | "stale" | null {
  if (priceAtLeast(c.vQ, c.vT, c.entryQ, c.entryT, TP_NUM, TP_DEN)) return "take-profit";
  if (priceAtMost(c.vQ, c.vT, c.entryQ, c.entryT, SL_NUM, SL_DEN)) return "stop-loss";
  if (slot - c.buySlot > MAX_HOLD_SLOTS) return "stale";
  return null;
}

/** Record the current price as the peak when it beats the peak so far. */
function notePrice(c: Curve): void {
  if (c.vT <= 0n || c.vQ <= 0n) return;
  if (c.peakT === 0n || c.vQ * c.peakT > c.peakQ * c.vT) {
    c.peakQ = c.vQ;
    c.peakT = c.vT;
  }
}

function getCurve(mint: string): Curve {
  let c = curves.get(mint);
  if (c === undefined) {
    c = {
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
    curves.set(mint, c);
  }
  return c;
}

function committedCount(): number {
  const mints = new Set<string>(positions.keys());
  for (const p of pending.values()) if (p.side === "buy") mints.add(p.mint);
  return mints.size;
}

function freeCash(): bigint {
  let free = cash;
  for (const p of pending.values()) {
    free -= txFee;
    if (p.side === "buy") free -= p.amount;
  }
  return free;
}

interface OrderOut {
  side: "buy" | "sell";
  client_id: string;
  mint: string;
  quote_lamports?: string;
  token_amount?: string;
  max_slippage_bps: number;
}

function onBatch(batch: any): OrderOut[] {
  const slot: number = batch.slot;
  // Fills first: pending orders resolve, sells clear.
  for (const f of batch.fills ?? []) {
    const p = pending.get(f.client_id);
    if (p !== undefined) {
      pending.delete(f.client_id);
      if (p.side === "sell") selling.delete(p.mint);
    }
  }
  // Account: cash and positions as of this batch.
  cash = BigInt(batch.account.cash_lamports);
  positions.clear();
  for (const pos of batch.account.positions ?? []) {
    const tokens = BigInt(pos.token_amount);
    if (tokens > 0n) {
      positions.set(pos.mint, {
        tokens,
        cost: BigInt(pos.cost_lamports),
      });
    }
  }
  // Marks: latest reserves for held or pending mints.
  for (const m of batch.marks ?? []) {
    const c = curves.get(m.mint);
    if (c === undefined) continue;
    c.vT = BigInt(m.virtual_token_reserves);
    c.vQ = BigInt(m.virtual_quote_reserves);
    c.realQ = BigInt(m.real_quote_reserves);
    notePrice(c);
  }
  // Events, in chain order.
  for (const e of batch.events ?? []) {
    if (e.event === "CreateEvent") {
      const c = getCurve(e.mint);
      c.createdSlot = e.slot;
      c.vT = BigInt(e.virtual_token_reserves);
      c.vQ = BigInt(e.virtual_sol_reserves);
      c.firstQ = c.vQ;
      c.firstT = c.vT;
      c.peakQ = c.vQ;
      c.peakT = c.vT;
      c.realQ = 0n;
    } else if (e.event === "TradeEvent") {
      const c = getCurve(e.mint);
      c.vT = BigInt(e.virtual_token_reserves);
      c.vQ = BigInt(e.virtual_quote_reserves);
      c.realQ = BigInt(e.real_quote_reserves);
      c.trades += 1;
      if (c.firstT === 0n) {
        c.firstQ = c.vQ;
        c.firstT = c.vT;
        c.peakQ = c.vQ;
        c.peakT = c.vT;
      }
      notePrice(c);
    } else if (e.event === "CompleteEvent") {
      const c = getCurve(e.mint);
      c.complete = true;
      selling.delete(e.mint);
    }
  }

  const orders: OrderOut[] = [];
  let free = freeCash();
  let slots = maxOpen - committedCount();

  // Exits first: free a slot before deciding new buys.
  for (const [mint, h] of positions) {
    if (selling.has(mint)) continue;
    const c = curves.get(mint);
    if (c === undefined || c.entryT === 0n) continue;
    if (exitReason(c, slot) === null) continue;
    if (orders.length >= maxOrdersPerBatch) break;
    const id = clientId();
    orders.push({
      side: "sell",
      client_id: id,
      mint,
      token_amount: h.tokens.toString(),
      max_slippage_bps: SELL_SLIPPAGE_BPS,
    });
    selling.add(mint);
    pending.set(id, { side: "sell", mint, amount: h.tokens });
    free -= txFee;
  }

  // Entries: every undecided mint, in creation order (Map insertion order),
  // checked fresh each batch so a pullback that forms after creation is seen.
  for (const c of curves.values()) {
    if (orders.length >= maxOrdersPerBatch) break;
    if (c.complete || c.decided) continue;
    if (c.firstT === 0n || c.peakT === 0n) continue;
    if (c.trades < MIN_TRADES) continue;
    if (c.realQ < MIN_REAL_QUOTE_LAMPORTS) continue;
    // Proved it can run: peak at least 1.3x creation.
    if (!priceAtLeast(c.peakQ, c.peakT, c.firstQ, c.firstT, PEAK_NUM, PEAK_DEN)) continue;
    // Pulled back: now at most 0.85x of the peak.
    if (!priceAtMost(c.vQ, c.vT, c.peakQ, c.peakT, DIP_NUM, DIP_DEN)) continue;
    // Still alive: now at least 1.05x creation.
    if (!priceAtLeast(c.vQ, c.vT, c.firstQ, c.firstT, ALIVE_NUM, ALIVE_DEN)) continue;
    const cap = (c.realQ * BigInt(maxOrderBps)) / 10000n;
    if (cap < MIN_BUY_LAMPORTS) continue;
    const amount = cap < STAKE_LAMPORTS ? cap : STAKE_LAMPORTS;
    if (slots <= 0 || free < amount + txFee) continue;
    c.decided = true;
    const id = clientId();
    orders.push({
      side: "buy",
      client_id: id,
      mint: c.mint,
      quote_lamports: amount.toString(),
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
    pending.set(id, { side: "buy", mint: c.mint, amount });
    c.entryQ = c.vQ;
    c.entryT = c.vT;
    c.buySlot = slot;
    free -= amount + txFee;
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
      maxOrdersPerBatch = msg.caps.max_orders_per_batch;
      maxOrderBps = msg.caps.max_order_bps_of_real_reserve;
      txFee =
        BigInt(msg.fees.base_fee_lamports) +
        BigInt(msg.fees.priority_fee_lamports);
    } else if (msg.type === "batch") {
      const orders = onBatch(msg);
      for (const o of orders) {
        if (!PUBKEY_RE.test(o.mint)) {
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
