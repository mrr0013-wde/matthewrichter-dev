// Entry, exit and fee math for /investing (docs/prds/PRD-investing.md).
// Shared by the paper bot (bot.ts) and the replay (scripts/investing-replay.mjs),
// so a rule change here is a rule change in both.
// Prices are dollars per contract (0 to 1), always for the side we hold.

// Kalshi's general taker fee: 0.07 x price x (1 - price) per contract.
// Source: CFTC filing rules10142633445.pdf (Oct 14, 2026), Appendix B.
export const takerFee = (price: number) => 0.07 * price * (1 - price);

export const WINDOW = 900; // every market lasts 15 minutes
export const ENTRY_MINUTE = 5;
export const MOMENTUM_MINUTES = 2;

const ENTRY_LOW = 0.55;
const ENTRY_HIGH = 0.75;
const MAX_SPREAD = 0.02;

export type Strike = { open: number; strike: number }; // the asset's price when a market opened
export type Backdrop = { day: number; today: number; calm: boolean };

// The bigger picture for one market, read from the opening prices of the markets
// before it. `history` is oldest first and ends with the current market.
export function backdrop(history: Strike[]): Backdrop {
  const now = history[history.length - 1];
  const strikes = new Map(history.map((h) => [h.open, h.strike]));
  // Latest known price at or up to 2 hours before `t` (markets close overnight and on weekends).
  const at = (t: number) => {
    for (let k = 0; k <= 8; k++) {
      const strike = strikes.get(t - k * WINDOW);
      if (strike) return strike;
    }
    return null;
  };
  const moves = history
    .slice(-193)
    .map((h, i, all) =>
      i && all[i - 1].open + WINDOW === h.open ? Math.abs(h.strike / all[i - 1].strike - 1) : null
    )
    .slice(-192);
  const known = (list: (number | null)[]) => list.filter((x) => x !== null);
  const mean = (list: number[]) => list.reduce((a, b) => a + b, 0) / list.length;
  const recent = known(moves.slice(-16));
  const usual = known(moves);
  const ratio = recent.length >= 8 && usual.length >= 96 ? mean(recent) / mean(usual) : null;
  const EST = 5 * 3600;
  const midnight = at(Math.floor((now.open - EST) / 86400) * 86400 + EST);
  const dayAgo = at(now.open - 86400);
  return {
    day: dayAgo ? now.strike / dayAgo - 1 : 0,
    today: midnight ? now.strike / midnight - 1 : 0,
    calm: ratio !== null && ratio >= 0.5 && ratio <= 2,
  };
}

// Bid and ask are for "yes". Buying "no" at x is the same as selling "yes" at 1 - x.
export type Quote = { bid: number; ask: number };

export function checkEntry(
  now: Quote & { bidSize: number; askSize: number },
  before: Quote | null, // the quote MOMENTUM_MINUTES ago
  bg: Backdrop
): { side: "yes" | "no"; price: number; reasons: string[] } | { side: null; reasons: string[] } {
  const inRange = (p: number) => p >= ENTRY_LOW && p < ENTRY_HIGH;
  const side = inRange(now.ask) ? "yes" : inRange(1 - now.bid) ? "no" : null;
  if (!side) return { side, reasons: ["Neither side costs 55-75¢"] };

  const price = side === "yes" ? now.ask : 1 - now.bid;
  const sign = side === "yes" ? 1 : -1;
  const onOffer = side === "yes" ? now.askSize : now.bidSize;
  const reasons: string[] = [];
  if (now.ask <= now.bid || now.ask - now.bid > MAX_SPREAD + 1e-9) reasons.push("Gap between buy and sell price is over 2¢");
  if (onOffer < 1 / (price + takerFee(price))) reasons.push("Not enough on offer to fill $1");
  if (!before || (now.bid + now.ask - before.bid - before.ask) * sign <= 1e-9) reasons.push("Price isn't rising");
  if (bg.day * sign <= 0 || bg.today * sign <= 0) reasons.push("Day trend doesn't agree");
  if (!bg.calm) reasons.push("Unusually flat or wild, or too little history");
  return { side, price, reasons };
}

export type ExitPlan = {
  stop?: number; // sell when down this fraction of the entry price
  takeProfit?: number; // sell when the contract price reaches this
  trail?: { from: number; to: number }; // once up `from`, sell if back to up `to`
  sellGreenLastMinute?: boolean;
};

export const EXIT_PLANS: Record<"A" | "B" | "C", ExitPlan> = {
  A: { stop: 0.4 },
  B: { stop: 0.15, takeProfit: 0.92, trail: { from: 0.2, to: 0.1 }, sellGreenLastMinute: true },
  C: {},
};

export type ExitReason = "stop" | "trail" | "take_profit" | "last_minute";

export function exitReason(
  plan: ExitPlan,
  { entry, peak, bid, minutesLeft }: { entry: number; peak: number; bid: number; minutesLeft: number }
): ExitReason | null {
  const gain = bid / entry - 1;
  const EPS = 1e-9; // so a price sitting exactly on a level counts as reaching it
  if (plan.stop !== undefined && gain <= -plan.stop + EPS) return "stop";
  if (plan.trail && peak / entry - 1 >= plan.trail.from - EPS && gain <= plan.trail.to + EPS) return "trail";
  if (plan.takeProfit !== undefined && bid >= plan.takeProfit - EPS) return "take_profit";
  if (plan.sellGreenLastMinute && minutesLeft <= 1 && gain > EPS) return "last_minute";
  return null;
}

// Profit on a $1 stake, where the $1 covers the contracts and the entry fee.
// Settlement pays $1 or $0 with no fee. A sale pays the bid minus a taker fee.
export function profit(
  entry: number,
  exit: { settled: boolean; price: number },
  entryFee = takerFee(entry)
): number {
  const contracts = 1 / (entry + entryFee);
  return contracts * (exit.settled ? exit.price : exit.price - takerFee(exit.price)) - 1;
}

// Play one trade forward with one price check per minute, like the bot.
// `bids` are the minute-end bids after entry, up to one minute before the close.
export function playTrade(
  plan: ExitPlan,
  entry: number,
  bids: number[],
  won: boolean,
  entryFee = takerFee(entry)
): { profit: number; reason: ExitReason | "settled" } {
  let peak = entry;
  for (let i = 0; i < bids.length; i++) {
    peak = Math.max(peak, bids[i]);
    const reason = exitReason(plan, { entry, peak, bid: bids[i], minutesLeft: bids.length - i });
    if (reason) return { profit: profit(entry, { settled: false, price: bids[i] }, entryFee), reason };
  }
  return { profit: profit(entry, { settled: true, price: won ? 1 : 0 }, entryFee), reason: "settled" };
}

// Average profit per trade with a 95% margin. Trades in the same 15-minute window
// move together, so pass one total per window and the margin treats it as one bet.
export function summarize(windows: { profit: number; trades: number }[]) {
  const n = windows.reduce((s, w) => s + w.trades, 0);
  const avg = windows.reduce((s, w) => s + w.profit, 0) / n;
  const g = windows.length;
  const ss = windows.reduce((s, w) => s + (w.profit - w.trades * avg) ** 2, 0);
  const margin = g > 1 ? (1.96 * Math.sqrt((ss * g) / (g - 1))) / n : Infinity;
  return { n, avg, margin };
}
