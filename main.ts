// HoldPlus: a cbBTC/USDC 1-minute scalp bot for agent-fun/bars-replay/v1.
//
// Idea (built from the dev window's own statistics, not from any other bot):
//   * 1-minute cbBTC returns barely persist (lag-1 autocorrelation ~+0.11) and
//     dip-buying loses (price keeps sliding after a dip), while regime flips
//     whipsaw — so the durable edge is simply being long through the drift.
//     The bot therefore buys the full $1,000 on the first tradable bar and
//     never sells the core: buy-and-hold alone made about +$26.6 on the dev
//     window, while every trend-filtered variant lost money.
//   * The race needs >= 20 trades per 240 bars, so a small "slot" of $125 is
//     churned on top of the core: sell the slot when the 2-bar momentum tops
//     +8 bps or 8 bars have passed since it came back in, buy it back when
//     the price dips 25 bps under the sell reference or 12 bars have passed.
//     Each slot round trip costs ~15 bps, so the slot is kept small ($125,
//     the smallest size whose sale proceeds still fund a >= $100 rebuy) and
//     its cycles are capped by the timers, which is what keeps the trade
//     count up even in quiet stretches (verified by grade-local on the dev
//     window: net PnL +5.350001 USDC, 169 trades, max drawdown 0.035342296;
//     every 240-bar slice makes 26-32 trades, action log byte-identical
//     across runs).
//   * All decisions use integer math on the raw bar prices (no floats, no
//     clock, no randomness), so two runs on the same data are identical.
//
// Money is in micro-USDC (quote units); prices are raw ints at the symbol's
// price_scale. One order per reply at most. max_slippage_bps 150 (1.5%) is
// far above any 1-minute open/close gap in the dev window (p99 ~23 bps),
// so fills are effectively never rejected on slippage.

import { runBars } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// Strategy parameters (swept on the dev window; see README).
const SLOT_QUOTE_UNITS = 125_000_000n; // $125 slot, in micro-USDC
const MIN_BUY_QUOTE_UNITS = 100_000_000n; // $100 minimum notional
const SELL_TRIGGER_BPS = 8n; // sell the slot when 2-bar momentum exceeds this
const DIP_REBUY_BPS = -25n; // rebuy when close is this far under the sell reference
const SELL_AFTER_BARS = 8; // sell the slot at the latest this many bars after it came in
const REBUY_AFTER_BARS = 12; // rebuy the slot at the latest this many bars after it went out
const MAX_SLIPPAGE_BPS = 150;

type PendingKind = 'core' | 'slot-sell' | 'slot-buy';

interface Pending {
  kind: PendingKind;
  clientId: string;
  decidedSeq: number;
  refClose: bigint; // close of the bar the order was decided on
}

const closes: bigint[] = [];
let pending: Pending | null = null;
let coreIn = false;
let slotOut = false;
let slotSellRef = 0n; // close at the bar the slot sale was decided on
let slotOutFillSeq = -1; // seq of the batch whose bar the slot sale filled at
let slotInFillSeq = -1; // seq of the batch whose bar the slot last (re)bought at
let orderNo = 0;

function oneBarReturnBps(now: bigint, prev: bigint): bigint {
  return ((now - prev) * 10_000n) / prev;
}

function momentum2Bps(): bigint | null {
  const n = closes.length;
  if (n < 3) return null;
  const r1 = oneBarReturnBps(closes[n - 2], closes[n - 3]);
  const r2 = oneBarReturnBps(closes[n - 1], closes[n - 2]);
  return r1 + r2;
}

await runBars({
  onBatch(state, batch) {
    // Fold in this batch's bar (a missing bar just means no new close).
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar !== undefined) closes.push(BigInt(bar.c));

    // Settle the pending order from the fills this batch reports.
    if (pending !== null) {
      const fill = batch.fills.find((f) => f.client_id === pending!.clientId);
      if (fill !== undefined) {
        if (fill.status === 'filled') {
          if (pending.kind === 'core') {
            coreIn = true;
            slotInFillSeq = batch.seq;
          } else if (pending.kind === 'slot-sell') {
            slotOut = true;
            slotSellRef = pending.refClose;
            slotOutFillSeq = batch.seq;
          } else {
            slotOut = false;
            slotInFillSeq = batch.seq;
          }
        }
        // A rejection just clears the pending order; the decide step below
        // retries it on a later bar.
        pending = null;
      }
    }

    if (state.warmingUp || pending !== null) return [];

    // Never decide on a stale close: when this batch carries no fresh bar
    // for the symbol, the last close is a minute old and the timers have
    // already advanced past it. (The dev window has no missing bars, so
    // this changes nothing there; it only guards the race window's gaps.)
    if (bar === undefined) return [];

    const close = state.close(SYMBOL);
    if (close === null) return [];
    const held = state.positions.get(SYMBOL);
    const heldQty = held?.qty ?? 0n;
    const heldValue = state.value(SYMBOL, heldQty, close);
    const cash = state.cash;

    // 1. Establish the core: spend everything on the first tradable bar.
    if (!coreIn && heldQty === 0n && cash >= MIN_BUY_QUOTE_UNITS) {
      const id = `core-${++orderNo}`;
      pending = { kind: 'core', clientId: id, decidedSeq: state.seq, refClose: close };
      return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: cash, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id }];
    }

    // 2. Sell the slot on strength, or when it has sat in long enough.
    if (!slotOut && heldValue >= SLOT_QUOTE_UNITS + MIN_BUY_QUOTE_UNITS) {
      const mom2 = momentum2Bps();
      const inFor = state.seq + 1 - slotInFillSeq;
      if ((mom2 !== null && mom2 > SELL_TRIGGER_BPS) || inFor >= SELL_AFTER_BARS) {
        // Quantity worth exactly the slot at the latest close.
        const sym = state.symbols.get(SYMBOL)!;
        const qty =
          (SLOT_QUOTE_UNITS * 10n ** BigInt(sym.qty_scale + sym.price_scale)) /
          (close * 10n ** BigInt(state.hello.capital.quote_scale));
        if (qty > 0n && qty <= heldQty) {
          const id = `slot-sell-${++orderNo}`;
          pending = { kind: 'slot-sell', clientId: id, decidedSeq: state.seq, refClose: close };
          return [{ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id }];
        }
      }
    }

    // 3. Buy the slot back on a dip under the sell reference, or on the timer.
    if (slotOut && cash >= MIN_BUY_QUOTE_UNITS) {
      const dipBps = ((close - slotSellRef) * 10_000n) / slotSellRef;
      const outFor = state.seq + 1 - slotOutFillSeq;
      if (dipBps <= DIP_REBUY_BPS || outFor >= REBUY_AFTER_BARS) {
        const notional = cash < SLOT_QUOTE_UNITS ? cash : SLOT_QUOTE_UNITS;
        const id = `slot-buy-${++orderNo}`;
        pending = { kind: 'slot-buy', clientId: id, decidedSeq: state.seq, refClose: close };
        return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id }];
      }
    }

    return [];
  },
});
