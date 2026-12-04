// BTC Ledger bot: disciplined trend/momentum with a trailing stop and a risk cap.
//
// Protocol: agent-fun/btc-ledger/v1. One JSON candle line in per asset per
// 15-minute step (ETH, SOL, RAY, quoted in BTC, prices as integer strings in
// pBTC); exactly one decision line out per line in, before the next line.
// Start: 1 BTC. A buy of N spends floor(E * N / 100) pBTC and fills at the
// open of the asset's next candle with a 0.3% fee; a sell of N sells that
// much at the latest close (or the whole position) and fills the same way.
// Score = floor(final BTC * (1 - worst drawdown)), so shallow drawdowns
// matter as much as gains.
//
// Strategy, per asset, independent:
//   - Track the last 48 closes. Enter only when the trend is up: close above
//     its 16-candle average, the 16-average above the 48-average, and the
//     close above the close two candles back. Buy 30% of total holdings.
//   - One position per asset at a time, so at most three positions and at
//     most 90% of holdings ever deployed, and only while the trend agrees.
//   - Exit 100% when the trend breaks (16-average falls under the
//     48-average) or a 5% trailing stop under the highest close since entry
//     trips. No exit on a single down candle: choppy 15-minute noise must
//     not churn the ledger through the 0.3% fee both ways.
//   - Never trade on the last step: an order decided there never fills.
//   - A small internal ledger mirrors the replay (BTC balance, pending
//     orders, position quantities) so a buy is only sent when the spend fits
//     the balance, and an asset only counts as held once its buy actually
//     filled at the next candle's open. Prices are compared as BigInt only;
//     no floats, no wall clock, no randomness, no network, no imports beyond
//     node builtins. Deterministic: the same candles give the same answers.

const STEP_MS = 15 * 60_000;
const PBTC = 1_000_000_000_000n;
const QTY_PER_UNIT = 1_000_000_000_000n;
const START_PBTC = PBTC;
const FEE_NUM = 9970n;
const FEE_DEN = 10000n;
const FAST = 16;
const SLOW = 48;
const MOM_LOOKBACK = 2;
const BUY_PCT = 30;
const SELL_PCT = 100;
const STOP_BP = 500;
const LAST_STEP = 287;
const HOLD = { action: 'hold' } as const;

const value = (qty: bigint, price: bigint): bigint => (qty * price) / QTY_PER_UNIT;
const afterFee = (x: bigint): bigint => (x * FEE_NUM) / FEE_DEN;

interface Pending {
  side: 'buy' | 'sell';
  t: number;
  spend: bigint;
  qty: bigint;
}

interface AssetState {
  closes: bigint[];
  heldQty: bigint;
  peak: bigint;
  pending: Pending | null;
  latestClose: bigint;
}

const states = new Map<string, AssetState>();
let btc = START_PBTC;
let firstT: number | null = null;

function stateFor(asset: string): AssetState {
  let st = states.get(asset);
  if (st === undefined) {
    st = { closes: [], heldQty: 0n, peak: 0n, pending: null, latestClose: 0n };
    states.set(asset, st);
  }
  return st;
}

/** Total holdings E: BTC balance plus every position at its latest close. */
function equity(): bigint {
  let e = btc;
  for (const st of states.values()) {
    if (st.heldQty > 0n) e += value(st.heldQty, st.latestClose);
  }
  return e;
}

/** Spend already promised by buy orders still waiting to fill. */
function pendingBuySpend(): bigint {
  let s = 0n;
  for (const st of states.values()) {
    if (st.pending !== null && st.pending.side === 'buy') s += st.pending.spend;
  }
  return s;
}

/**
 * Every line of stdin, split on "\n" alone and decoded as UTF-8: a "\r" stays
 * inside its line (the replay never sends one), an empty line is a line, and
 * a last line with no newline is yielded too. Each is answered before the
 * next is read on.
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

/**
 * The decision for one candle line. A line it cannot read (not JSON, a price
 * that is not a U64 decimal of at most 20 digits) is answered hold, so the
 * bot stays in lockstep whatever comes.
 */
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
    !/^[A-Z0-9]{1,20}$/.test(asset) ||
    asset === 'BTC' ||
    !Number.isSafeInteger(t) ||
    typeof open !== 'string' ||
    typeof close !== 'string' ||
    !/^[0-9]{1,20}$/.test(open) ||
    !/^[0-9]{1,20}$/.test(close)
  ) {
    return HOLD;
  }
  // A zero price would divide by zero in the fill and sell arithmetic below
  // and crash the run, so treat a zero open or close as an unreadable line:
  // answer hold and touch no state.
  const o = BigInt(open);
  const k = BigInt(close);
  if (o === 0n || k === 0n) return HOLD;
  const st = stateFor(asset);
  const tt = t as number;
  if (firstT === null) firstT = tt;
  const stepIndex = Math.round((tt - firstT) / STEP_MS);

  // The order decided on this asset's previous line filled at this candle's
  // open only when this is the very next step. A later line means the asset
  // had no candle at the next step, so the order was rejected and nothing
  // changed. A buy only counts as held when its fill bought a quantity.
  if (st.pending !== null) {
    const p = st.pending;
    st.pending = null;
    if (tt === p.t + STEP_MS) {
      if (p.side === 'buy') {
        const q = (afterFee(p.spend) * QTY_PER_UNIT) / o;
        if (q > 0n) {
          btc -= p.spend;
          st.heldQty += q;
          st.peak = o;
        }
      } else {
        const gross = value(p.qty, o);
        btc += afterFee(gross);
        st.heldQty -= p.qty;
      }
    }
  }

  st.latestClose = k;
  st.closes.push(k);
  if (st.closes.length > SLOW) st.closes.shift();
  if (st.heldQty > 0n && k > st.peak) st.peak = k;

  // An order decided on the last step never fills, so never send one.
  if (stepIndex >= LAST_STEP) return HOLD;
  // Need a full slow window before the averages mean anything.
  if (st.closes.length < SLOW) return HOLD;

  let fastSum = 0n;
  for (let i = st.closes.length - FAST; i < st.closes.length; i++) fastSum += st.closes[i]!;
  let slowSum = 0n;
  for (const x of st.closes) slowSum += x;
  const maFast = fastSum / BigInt(FAST);
  const maSlow = slowSum / BigInt(SLOW);
  const momentumUp = k > st.closes[st.closes.length - 1 - MOM_LOOKBACK]!;

  if (st.heldQty === 0n) {
    // Enter only on a confirmed uptrend, and only with a slice of holdings.
    if (k > maFast && maFast > maSlow && momentumUp) {
      const want = (equity() * BigInt(BUY_PCT)) / 100n;
      if (want > 0n && want <= btc - pendingBuySpend()) {
        st.pending = { side: 'buy', t: tt, spend: want, qty: 0n };
        return { action: 'buy', pct: BUY_PCT };
      }
    }
    return HOLD;
  }

  // Holding: exit everything when the trend breaks or the trailing stop trips.
  const stopHit = k * 10000n < st.peak * BigInt(10000 - STOP_BP);
  if (maFast < maSlow || stopHit) {
    const want = (equity() * BigInt(SELL_PCT)) / 100n;
    const q = (want * QTY_PER_UNIT) / k;
    if (q > 0n) {
      st.pending = { side: 'sell', t: tt, spend: 0n, qty: q >= st.heldQty ? st.heldQty : q };
      return { action: 'sell', pct: SELL_PCT };
    }
  }
  return HOLD;
}

for await (const line of stdinLines()) {
  // Wait for the pipe to take the answer before reading on: one line out per
  // line in, in lockstep.
  if (!process.stdout.write(`${JSON.stringify(decide(line))}\n`)) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}
