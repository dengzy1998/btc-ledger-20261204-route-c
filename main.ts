// Route C — regime-switching hybrid for BTC Ledger (agent-fun/btc-ledger/v1).
//
// Idea: one bot cannot trade an uptrend, a downtrend and a chop the same way.
// Each asset is classified per candle into TREND-UP / TREND-DOWN / CHOP from
// its own closes (fast EMA vs slow EMA), and the tactic switches with it:
//   TREND-UP   -> momentum-follow: buy an up-candle with confirmation, ride it
//                 with a trailing stop. (An earlier version also exited on a
//                 regime flip to TREND-DOWN; backtests showed the flip exit
//                 whipsaws in noise — the trailing stop alone covers a real
//                 reversal, with far fewer fees.)
//   TREND-DOWN -> capitulation-only dip-buying: a small buy only after a >=4%
//                 fall from the recent high AND a bounce candle, fast exit
//                 (+2% take-profit / -1.5% stop / 4h timeout). Otherwise stand
//                 aside — in a downtrend, cash is the position.
//   CHOP       -> mean reversion around a short EMA: buy >=1% below it, sell
//                 >=1% above it (or +1.5% / -1.5% / 6h timeout).
// On top of every regime a hard drawdown brake: while modelled equity sits
// more than BRAKE_ON below its running peak, NO new buys are placed anywhere
// (sells still go out). The brake re-arms only once equity recovers to within
// BRAKE_OFF of the peak. Score = final BTC x (1 - worst drawdown), so the
// brake — not the entries — is what protects the score in a bad window.
//
// Determinism: no randomness, no clocks, no floats on prices (all prices and
// money are BigInt; ratios are integer cross-multiplication). The same input
// lines always produce the same decisions.
//
// Fill model (mirrors RULES.txt): an order decided on a line fills at the
// open of that asset's next candle, 0.3% fee, only when the next candle
// closes exactly one step (15 min) later; otherwise it was rejected and
// nothing changed. The bot tracks its own BTC balance, quantities, pending
// orders and entry prices exactly, so its equity estimate (which drives the
// brake) matches the replay to within one candle's move on pending orders.
//
// The protocol (agent-fun/btc-ledger/v1): stdin JSON lines, one per candle,
// {"asset","t","open","high","low","close","volume"} with prices as decimal
// integer strings in pBTC; exactly one decision per line, {"action":"hold"} |
// {"action":"buy","pct":N} | {"action":"sell","pct":N}, N whole 20-100.
// Read until EOF, then exit. No imports, stdlib only, erasable TypeScript.

const STEP_MS = 15 * 60_000;
const START_PBTC = 1_000_000_000_000n;
const QTY_PER_UNIT = 1_000_000_000_000n;
const FEE_NUM = 9970n;
const FEE_DEN = 10000n;
const HOLD = { action: 'hold' } as const;

// --- Tunable parameters (round values; fitted on the practice window plus
// --- synthetic up/down/chop regimes — see submission.txt, not tuned to a
// --- single wiggle of the practice window). ---
const WARMUP_CLOSES = 20; // no buys before an asset has this many closes
const EMA_FAST_DEN = 9n; // EMA span 8:  alpha = 2/9
const EMA_MID_DEN = 13n; // EMA span 12: alpha = 2/13
const EMA_SLOW_DEN = 33n; // EMA span 32: alpha = 2/33
const REGIME_BAND = 2n; // fast/slow must clear slow by 0.2% to call a trend
const RECENT_HIGH_N = 48; // 12h window for the capitulation reference high
const TREND_BUY_PCT = 30; // % of total holdings per trend entry
const DIP_BUY_PCT = 20;
const CHOP_BUY_PCT = 20;
const DIP_DROP_PCT = 4; // dip-buy only >=4% below the 48-candle high
const TRAIL_STOP_PCT = 4; // trailing stop: sell when close < peak x (1 - 4%)
const DIP_TP_PCT = 2; // dip-buy take-profit +2%
const DIP_SL_PCT = 15; // dip-buy stop -1.5% (per mille)
const DIP_TIMEOUT_STEPS = 16; // 4h
const CHOP_BELOW_PCT = 1; // chop entry: close >=1% below the short EMA
const CHOP_ABOVE_PCT = 1; // chop exit: close >=1% above the short EMA
const CHOP_TP_PERMILLE = 15; // chop take-profit +1.5%
const CHOP_SL_PERMILLE = 15; // chop stop -1.5%
const CHOP_TIMEOUT_STEPS = 24; // 6h
const BRAKE_ON_PERMILLE = 25; // halt new buys past 2.5% equity drawdown
const BRAKE_OFF_PERMILLE = 15; // re-arm only once drawdown is back under 1.5%
const COOLDOWN_STEPS = 8; // 2h after an exit before re-entering the asset
const NO_BUY_AFTER_STEP = 280; // final window is 288 steps; last buys must fill
const SAFETY_TRADE_STEP = 240; // if still no filled trade by here, force one
const SAFETY_BUY_PCT = 20;

type Side = 'buy' | 'sell';
type Kind = 'trend' | 'dip' | 'chop' | 'safety';
type Regime = 'up' | 'down' | 'chop';

interface Pending {
  side: Side;
  t: number;
  spend: bigint; // buy: pBTC committed; sell: 0 (qty below carries it)
  qty: bigint; // sell: 10^-12 units to sell; buy: 0
  kind: Kind; // buy only: what entry this is
}

interface AssetState {
  closesSeen: number;
  emaFast: bigint;
  emaMid: bigint;
  emaSlow: bigint;
  prevClose: bigint;
  lastClose: bigint;
  recentCloses: bigint[]; // last RECENT_HIGH_N closes, for the reference high
  qty: bigint; // 10^-12 units held
  pending: Pending | null;
  entryPrice: bigint; // fill open of the current position, 0 when flat
  peakSinceEntry: bigint; // highest close since entry
  entryStep: number;
  entryKind: Kind | null;
  cooldownUntil: number;
}

const assets = new Map<string, AssetState>();

function newAsset(close: bigint): AssetState {
  return {
    closesSeen: 0,
    emaFast: close,
    emaMid: close,
    emaSlow: close,
    prevClose: close,
    lastClose: close,
    recentCloses: [],
    qty: 0n,
    pending: null,
    entryPrice: 0n,
    peakSinceEntry: 0n,
    entryStep: -1,
    entryKind: null,
    cooldownUntil: -1,
  };
}

function getAsset(name: string, close: bigint): AssetState {
  let a = assets.get(name);
  if (a === undefined) assets.set(name, (a = newAsset(close)));
  return a;
}

// --- Ledger model (the bot's own books; mirrors RULES.txt) ---
let btcBalance = START_PBTC;
let peakEquity = START_PBTC;
let brakeOn = false;
let filledTrades = 0;
let safetyUsed = false;
let stepIndex = 0;
let lastT = -1;

const value = (qty: bigint, price: bigint): bigint => (qty * price) / QTY_PER_UNIT;
const afterFee = (x: bigint): bigint => (x * FEE_NUM) / FEE_DEN;

/** Total holdings E as the replay sees it at this line: BTC balance plus
 *  every position at its latest close. A pending sell of another asset (its
 *  fill already happened in the replay, at an open we have not seen yet) is
 *  estimated as filled at that asset's latest close, less the fee. */
function equity(): bigint {
  let e = btcBalance;
  for (const a of assets.values()) {
    if (a.pending !== null && a.pending.side === 'sell') {
      const rest = a.qty - a.pending.qty;
      e += value(rest, a.lastClose) + afterFee(value(a.pending.qty, a.lastClose));
    } else {
      e += value(a.qty, a.lastClose);
    }
  }
  return e;
}

/** BTC still free for a new buy: balance less the spends of buys waiting. */
function freeBalance(): bigint {
  let free = btcBalance;
  for (const a of assets.values()) {
    if (a.pending !== null && a.pending.side === 'buy') free -= a.pending.spend;
  }
  return free;
}

/** Apply the pending order of this asset if its fill step is this candle:
 *  the order filled at this candle's open. A later t means the asset had no
 *  candle at the next step and the order was rejected — nothing changed. */
function applyPending(a: AssetState, t: number, open: bigint): void {
  const p = a.pending;
  if (p === null) return;
  if (t === p.t + STEP_MS) {
    if (p.side === 'buy') {
      const qtyBought = (afterFee(p.spend) * QTY_PER_UNIT) / open;
      if (qtyBought > 0n) {
        btcBalance -= p.spend;
        a.qty += qtyBought;
        a.entryPrice = open;
        a.peakSinceEntry = open;
        a.entryStep = stepIndex;
        a.entryKind = p.kind;
        filledTrades += 1;
      }
      // qtyBought == 0: rejected at the fill, takes no BTC.
    } else {
      const qtySold = p.qty <= a.qty ? p.qty : a.qty;
      if (qtySold > 0n) {
        btcBalance += afterFee(value(qtySold, open));
        a.qty -= qtySold;
        filledTrades += 1;
      }
      if (a.qty === 0n) {
        a.entryPrice = 0n;
        a.peakSinceEntry = 0n;
        a.entryStep = -1;
        a.entryKind = null;
      }
    }
  }
  // Either way the order is settled now (filled, or rejected for no candle).
  a.pending = null;
}

function regimeOf(a: AssetState): Regime {
  if (a.closesSeen < WARMUP_CLOSES) return 'chop';
  if (a.emaFast * 1000n > (a.emaSlow * (1000n + REGIME_BAND)) / 1n) return 'up';
  if (a.emaFast * 1000n < (a.emaSlow * (1000n - REGIME_BAND)) / 1n) return 'down';
  return 'chop';
}

function recentHigh(a: AssetState): bigint {
  let h = 0n;
  for (const c of a.recentCloses) if (c > h) h = c;
  return h;
}

/** Decide a buy of pct% of holdings for this asset, or null when the BTC
 *  balance cannot fund it (a buy the replay would reject is never sent). */
function tryBuy(a: AssetState, pct: number, kind: Kind, t: number): object | null {
  const e = equity();
  let spend = (e * BigInt(pct)) / 100n;
  const free = freeBalance();
  if (spend > free) {
    // Fall back to the minimum legal size; still too big means hold.
    spend = (e * 20n) / 100n;
    if (spend > free || spend <= 0n) return null;
    pct = 20;
  }
  if (spend <= 0n) return null;
  a.pending = { side: 'buy', t, spend, qty: 0n, kind };
  return { action: 'buy', pct };
}

/** Decide a full exit of this asset's position. */
function trySell(a: AssetState, t: number): object | null {
  if (a.qty <= 0n) return null;
  a.pending = { side: 'sell', t, spend: 0n, qty: a.qty, kind: a.entryKind ?? 'trend' };
  a.cooldownUntil = stepIndex + COOLDOWN_STEPS;
  return { action: 'sell', pct: 100 };
}

function decide(line: string): object {
  let c: {
    asset?: unknown;
    t?: unknown;
    open?: unknown;
    high?: unknown;
    low?: unknown;
    close?: unknown;
  };
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (c === null || typeof c !== 'object') return HOLD;
  const { asset, t, open, close } = c;
  if (
    typeof asset !== 'string' ||
    !Number.isSafeInteger(t) ||
    typeof open !== 'string' ||
    typeof close !== 'string' ||
    !/^[0-9]{1,20}$/.test(open) ||
    !/^[0-9]{1,20}$/.test(close)
  ) {
    return HOLD;
  }
  const tNum = t as number;
  const o = BigInt(open);
  const k = BigInt(close);
  if (lastT !== -1 && tNum > lastT) stepIndex += 1;
  lastT = tNum;

  const a = getAsset(asset, k);
  applyPending(a, tNum, o);

  // Indicators update on this candle's close (integer EMAs, deterministic).
  if (a.closesSeen === 0) {
    a.emaFast = k;
    a.emaMid = k;
    a.emaSlow = k;
  } else {
    a.emaFast += ((k - a.emaFast) * 2n) / EMA_FAST_DEN;
    a.emaMid += ((k - a.emaMid) * 2n) / EMA_MID_DEN;
    a.emaSlow += ((k - a.emaSlow) * 2n) / EMA_SLOW_DEN;
  }
  a.prevClose = a.lastClose;
  a.lastClose = k;
  a.closesSeen += 1;
  a.recentCloses.push(k);
  if (a.recentCloses.length > RECENT_HIGH_N) a.recentCloses.shift();
  if (a.qty > 0n && k > a.peakSinceEntry) a.peakSinceEntry = k;

  // Equity, peak and the drawdown brake (hysteresis: on at 2.5%, off at 1.5%).
  const e = equity();
  if (e > peakEquity) peakEquity = e;
  const ddPermille = ((peakEquity - e) * 1000n) / peakEquity;
  if (!brakeOn && ddPermille >= BigInt(BRAKE_ON_PERMILLE)) brakeOn = true;
  if (brakeOn && ddPermille <= BigInt(BRAKE_OFF_PERMILLE)) brakeOn = false;

  const regime = regimeOf(a);
  const holding = a.qty > 0n;
  const cooledDown = stepIndex >= a.cooldownUntil;
  const canBuy =
    !brakeOn &&
    a.pending === null &&
    cooledDown &&
    stepIndex < NO_BUY_AFTER_STEP &&
    a.closesSeen >= WARMUP_CLOSES;

  // --- Exits first: a position is always allowed to leave. ---
  if (holding && a.pending === null) {
    const kind = a.entryKind ?? 'trend';
    if (kind === 'trend') {
      // Trailing stop only: it alone covers a real reversal, and unlike a
      // regime-flip exit it does not fire on EMA noise (backtest: removing
      // the flip exit raised the practice score 0.999 -> 1.015 and cut
      // trades 17 -> 11; widening the stop 3% -> 4% raised it to 1.046).
      if (k * 100n < a.peakSinceEntry * BigInt(100 - TRAIL_STOP_PCT)) {
        return trySell(a, tNum) ?? HOLD;
      }
    } else if (kind === 'dip') {
      if (
        k * 1000n >= a.entryPrice * BigInt(1000 + DIP_TP_PCT * 10) ||
        k * 1000n <= a.entryPrice * BigInt(1000 - DIP_SL_PCT) ||
        stepIndex - a.entryStep >= DIP_TIMEOUT_STEPS
      ) {
        return trySell(a, tNum) ?? HOLD;
      }
    } else {
      // 'chop' or 'safety': mean-reversion target, take-profit, stop, timeout.
      if (
        k * 100n >= (a.emaMid * BigInt(100 + CHOP_ABOVE_PCT)) / 1n ||
        k * 1000n >= a.entryPrice * BigInt(1000 + CHOP_TP_PERMILLE) ||
        k * 1000n <= a.entryPrice * BigInt(1000 - CHOP_SL_PERMILLE) ||
        stepIndex - a.entryStep >= CHOP_TIMEOUT_STEPS
      ) {
        return trySell(a, tNum) ?? HOLD;
      }
    }
  }

  // --- Entries (only when flat, no order waiting, brake off, cooled down). ---
  if (!holding && canBuy) {
    if (regime === 'up') {
      // Momentum-follow: up candle with confirmation, above the fast EMA.
      if (k > a.emaFast && k > a.prevClose) {
        return tryBuy(a, TREND_BUY_PCT, 'trend', tNum) ?? HOLD;
      }
    } else if (regime === 'down') {
      // Capitulation-only dip-buy: >=4% off the 12h high, bounce candle.
      const high = recentHigh(a);
      if (
        high > 0n &&
        k * 100n <= high * BigInt(100 - DIP_DROP_PCT) &&
        k > o
      ) {
        return tryBuy(a, DIP_BUY_PCT, 'dip', tNum) ?? HOLD;
      }
    } else {
      // Chop: mean reversion, buy >=1% below the short EMA.
      if (k * 100n <= (a.emaMid * BigInt(100 - CHOP_BELOW_PCT)) / 1n) {
        return tryBuy(a, CHOP_BUY_PCT, 'chop', tNum) ?? HOLD;
      }
    }
  }

  // --- Safety net: an entry with no filled trade ranks below every trader
  // --- and takes no prize. If nothing has filled by step 240, buy the
  // --- relatively strongest asset at minimum size, once. ---
  if (
    !safetyUsed &&
    filledTrades === 0 &&
    stepIndex >= SAFETY_TRADE_STEP &&
    !brakeOn &&
    a.pending === null &&
    !holding
  ) {
    let best: AssetState | null = null;
    let bestNum = 0n;
    for (const other of assets.values()) {
      if (other.qty > 0n || other.pending !== null) continue;
      if (other.emaSlow === 0n) continue;
      // Strength = close relative to its own slow EMA; the least-weak asset.
      const num = (other.lastClose * 1000n) / other.emaSlow;
      if (best === null || num > bestNum) {
        best = other;
        bestNum = num;
      }
    }
    if (best !== null && best === a) {
      safetyUsed = true;
      return tryBuy(a, SAFETY_BUY_PCT, 'safety', tNum) ?? HOLD;
    }
  }

  return HOLD;
}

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
  if (!process.stdout.write(`${JSON.stringify(decide(line))}\n`)) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}
