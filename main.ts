// BTC Ledger bot — EMA-crossover trend follower with a drawdown guard.
//
// Strategy (see STRATEGY.md for the full write-up):
//   * Per asset, track the log close and two exponential moving averages
//     (fast 8 steps = 2h, slow 32 steps = 8h) plus the 32-step log return.
//   * Enter (buy 30% of total holdings) only when the fast EMA sits clearly
//     above the slow EMA AND the 8-hour return is solidly positive: a real
//     multi-hour trend, not 15-minute noise. At most 90% of holdings invested.
//   * Exit (sell 100%, i.e. the whole position) when the fast EMA falls below
//     the slow EMA for two straight decisions, or on a 5% stop from the fill
//     price, or a 5% trailing fall from the position's peak.
//   * Portfolio drawdown guard: if total holdings fall more than 3% below
//     their peak, exit positions and block new entries for 16 steps.
//   * After an exit, the same asset is blocked from re-entry for 16 steps
//     (kills whipsaw churn), and no new buys are opened in the last 16 steps
//     of the 288-step window (an order on the last step never fills).
//   * Fills happen at the next candle's open, so the bot mirrors the ledger
//     exactly in BigInt: cash, quantities, pending orders and total holdings.
//     Signals use float log-prices only; all money math is exact integers.
//   * Fully deterministic: no randomness, no clock, no I/O besides stdin/stdout.
//
// Protocol: agent-fun/btc-ledger/v1 — one JSON candle line in per stdin line,
// exactly one JSON decision line out before the next line arrives, then exit
// when stdin closes. Any line it cannot parse is answered with a hold so the
// bot stays in lockstep.

const STEP_MS = 900000n; // 15 minutes, as a BigInt for exact step math
const QTY_PER_UNIT = 10n ** 12n; // quantities are counted in 10^-12 units
const FEE_NUM = 9970n; // 0.3% fee: keep 9970 of every 10000
const FEE_DEN = 10000n;
const START_PBTC = 10n ** 12n; // 1 BTC of paper money

// --- Tunable strategy parameters (chosen on the dev window + synthetic
// --- stress regimes; see STRATEGY.md). ---
const EMA_FAST = 8; // 2 hours
const EMA_SLOW = 32; // 8 hours
const WARM_STEPS = 32; // need 32 closes before any signal exists
const ENTRY_MARGIN = 0.004; // fast EMA must clear slow EMA by 0.4% (log)
const ENTRY_R32 = 0.012; // ...and the 8h return must exceed +1.2%
const EXIT_MARGIN = 0.001; // exit when fast EMA drops 0.1% under slow EMA
const EXIT_CONFIRM = 2; // ...for this many straight decisions
const STOP_PCT = 0.05; // hard stop: 5% below the fill price
const TRAIL_PCT = 0.05; // trailing stop: 5% below the position's peak
const BUY_PCT = 30; // each entry buys 30% of total holdings
const MAX_INVEST_NUM = 90n; // never more than 90% of holdings invested
const DD_GUARD = 0.03; // portfolio drawdown that triggers the guard
const GUARD_COOL_STEPS = 16; // guard blocks new entries this many steps
const REENTRY_COOL_STEPS = 16; // per-asset re-entry block after an exit
const NO_BUY_AFTER_STEP = 272; // no new buys in the last 16 of 288 steps
const HISTORY_MAX = 64; // log closes kept per asset (need 33 for r32)

const HOLD = { action: 'hold' } as const;

type Side = 'buy' | 'sell';

interface PendingOrder {
  side: Side;
  /** A buy's spend in pBTC, or a sell's quantity in 10^-12 units. */
  amount: bigint;
  /** The step whose line this order was decided on. */
  step: number;
}

interface AssetState {
  closes: number[]; // log closes, newest last
  emaFast: number | null;
  emaSlow: number | null;
  qty: bigint; // units held, in 10^-12 units
  latest: bigint; // latest close, pBTC per whole unit
  entryLog: number; // log of the fill price of the current position
  peakLog: number; // log of the highest close since entry
  pending: PendingOrder | null;
  coolUntil: number; // step before which re-entry is blocked
  belowCount: number; // straight decisions with fast EMA under slow EMA
}

const value = (qty: bigint, price: bigint): bigint => (qty * price) / QTY_PER_UNIT;
const afterFee = (x: bigint): bigint => (x * FEE_NUM) / FEE_DEN;

let cash: bigint = START_PBTC;
let peakEquity: bigint = START_PBTC;
let guardUntil = -1;
let t0: bigint | null = null;
const assets = new Map<string, AssetState>();

function assetState(asset: string): AssetState {
  let s = assets.get(asset);
  if (s === undefined) {
    s = {
      closes: [],
      emaFast: null,
      emaSlow: null,
      qty: 0n,
      latest: 0n,
      entryLog: 0,
      peakLog: 0,
      pending: null,
      coolUntil: -1,
      belowCount: 0,
    };
    assets.set(asset, s);
  }
  return s;
}

/** Total holdings E: BTC balance plus every position at its latest close. */
function equity(): bigint {
  let e = cash;
  for (const s of assets.values()) {
    if (s.qty > 0n && s.latest > 0n) e += value(s.qty, s.latest);
  }
  return e;
}

/** Spend already promised by buys still waiting to fill. */
function reservedBuys(): bigint {
  let r = 0n;
  for (const s of assets.values()) {
    if (s.pending !== null && s.pending.side === 'buy') r += s.pending.amount;
  }
  return r;
}

function decide(line: string): object {
  let c: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (c === null || typeof c !== 'object') return HOLD;
  const { asset, t, open, close } = c;
  if (
    typeof asset !== 'string' ||
    !/^(?!BTC$)[A-Z0-9]{1,20}$/.test(asset) ||
    typeof t !== 'number' ||
    !Number.isSafeInteger(t) ||
    t < 0 ||
    typeof open !== 'string' ||
    typeof close !== 'string' ||
    !/^[0-9]{1,20}$/.test(open) ||
    !/^[0-9]{1,20}$/.test(close)
  ) {
    return HOLD;
  }
  const openPrice = BigInt(open);
  const closePrice = BigInt(close);
  if (openPrice <= 0n || closePrice <= 0n) return HOLD;

  if (t0 === null) t0 = BigInt(t);
  const step = Number((BigInt(t) - t0) / STEP_MS);
  const s = assetState(asset);

  // The order decided on this asset's previous line filled at this candle's
  // open when this is the very next step. A later line means the order was
  // rejected (no candle at the next step): drop it, nothing changed.
  if (s.pending !== null) {
    const p = s.pending;
    if (step === p.step + 1) {
      if (p.side === 'buy') {
        const q = (afterFee(p.amount) * QTY_PER_UNIT) / openPrice;
        if (q > 0n) {
          cash -= p.amount;
          s.qty += q;
          s.entryLog = Math.log(Number(openPrice));
          s.peakLog = s.entryLog;
          s.belowCount = 0;
        }
      } else {
        const gross = value(p.amount, openPrice);
        cash += afterFee(gross);
        s.qty -= p.amount;
        if (s.qty === 0n) {
          s.entryLog = 0;
          s.peakLog = 0;
        }
      }
    } else if (step > p.step + 1) {
      // Rejected: the fill never happened, balances untouched.
    } else {
      // Same step again (never sent by the replay): keep waiting, hold.
      return HOLD;
    }
    s.pending = null;
  }

  s.latest = closePrice;
  const lc = Math.log(Number(closePrice));
  s.closes.push(lc);
  if (s.closes.length > HISTORY_MAX) s.closes.splice(0, s.closes.length - HISTORY_MAX);

  const alphaFast = 2 / (EMA_FAST + 1);
  const alphaSlow = 2 / (EMA_SLOW + 1);
  s.emaFast = s.emaFast === null ? lc : alphaFast * lc + (1 - alphaFast) * s.emaFast;
  s.emaSlow = s.emaSlow === null ? lc : alphaSlow * lc + (1 - alphaSlow) * s.emaSlow;

  const e = equity();
  if (e > peakEquity) peakEquity = e;
  const drawdown = peakEquity > 0n ? Number(peakEquity - e) / Number(peakEquity) : 0;
  if (drawdown > DD_GUARD && step > guardUntil) guardUntil = step + GUARD_COOL_STEPS;
  const guardActive = step <= guardUntil;

  if (s.closes.length <= WARM_STEPS) return HOLD;
  // By this point any pending order for this asset has been resolved above
  // (filled at this candle's open, dropped as rejected, or held on a
  // same-step repeat), so no second order for the asset can stack here.

  const r32 = s.closes[s.closes.length - 1]! - s.closes[s.closes.length - 1 - 32]!;
  const cross = s.emaFast! - s.emaSlow!;
  const held = s.qty > 0n;

  if (held) {
    if (lc > s.peakLog) s.peakLog = lc;
    if (cross < -EXIT_MARGIN) s.belowCount += 1;
    else s.belowCount = 0;
    const exitSignal =
      s.belowCount >= EXIT_CONFIRM ||
      lc - s.entryLog < -STOP_PCT ||
      s.peakLog - lc > TRAIL_PCT ||
      guardActive;
    if (exitSignal) {
      // Sell 100% of total holdings: that is at least the whole position,
      // so the position closes in full.
      s.pending = { side: 'sell', amount: s.qty, step };
      s.coolUntil = step + REENTRY_COOL_STEPS;
      s.belowCount = 0;
      return { action: 'sell', pct: 100 };
    }
    return HOLD;
  }

  // Flat: only enter on a confirmed multi-hour uptrend.
  if (guardActive) return HOLD;
  if (step > NO_BUY_AFTER_STEP) return HOLD;
  if (step < s.coolUntil) return HOLD;
  const invested = e - cash;
  if (invested * 100n > MAX_INVEST_NUM * e) return HOLD;
  if (cross > ENTRY_MARGIN && r32 > ENTRY_R32) {
    const spend = (e * BigInt(BUY_PCT)) / 100n;
    if (spend > cash - reservedBuys()) return HOLD;
    s.pending = { side: 'buy', amount: spend, step };
    return { action: 'buy', pct: BUY_PCT };
  }
  return HOLD;
}

/**
 * Lines of stdin, split on "\n" alone and decoded as UTF-8. An empty line is
 * a line (answered with a hold); a last line with no newline is yielded too.
 */
async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

for await (const line of stdinLines()) {
  // Wait for the pipe to take the answer before reading on: one line out per
  // line in, in lockstep.
  if (!process.stdout.write(`${JSON.stringify(decide(line))}\n`)) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}
