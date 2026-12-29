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

export const ENTRY_LOW = 0.55;
export const ENTRY_HIGH = 0.75;
export const MAX_SPREAD = 0.02;
export const CALM_LOW = 0.5;
export const CALM_HIGH = 2;

// Why the main bot skipped a market. Saved with every decision, and /investing
// matches on this text, so changing one breaks the log for older markets.
export const SKIP = {
  cost: "Neither side costs 55-75¢",
  gap: "Gap between buy and sell price is over 2¢",
  size: "Not enough on offer to fill $1",
  rising: "Price isn't rising",
  trend: "Day trend doesn't agree",
  calm: "Unusually flat or wild, or too little history",
};

export type Strike = { open: number; strike: number }; // the asset's price when a market opened
export type Backdrop = {
  day: number; // change since a day ago
  today: number; // change since midnight ET
  calm: boolean;
  // The numbers behind those three, kept so /investing can show the math
  price: number;
  dayAgo: number | null;
  midnight: number | null;
  swing: number | null; // size of the last 16 moves against the usual size
};

// The bigger picture for one market, read from the opening prices of the markets
// before it. `history` is oldest first and ends with the current market.
export function backdrop(history: Strike[]): Backdrop {
  const now = history[history.length - 1];
  // Latest known price at or before `t`. Over a weekend that is Friday's last price.
  const at = (t: number) => history.findLast((h) => h.open <= t)?.strike ?? null;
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
    calm: ratio !== null && ratio >= CALM_LOW && ratio <= CALM_HIGH,
    price: now.strike,
    dayAgo,
    midnight,
    swing: ratio,
  };
}

// Bid and ask are for "yes". Buying "no" at x is the same as selling "yes" at 1 - x.
export type Quote = { bid: number; ask: number };
export type Book = Quote & { bidSize: number; askSize: number };

// The side that costs at least `low` and less than `high`, if there is one.
function sideCosting(now: Quote, low: number, high: number): { side: "yes" | "no"; price: number } | null {
  const inRange = (p: number) => p >= low - 1e-9 && p < high - 1e-9;
  if (inRange(now.ask)) return { side: "yes", price: now.ask };
  if (inRange(1 - now.bid)) return { side: "no", price: 1 - now.bid };
  return null;
}
const tightGap = (now: Quote) => now.ask > now.bid && now.ask - now.bid <= MAX_SPREAD + 1e-9;
const canFill = (now: Book, side: "yes" | "no", price: number) =>
  (side === "yes" ? now.askSize : now.bidSize) >= 1 / (price + takerFee(price));
const rising = (now: Quote, before: Quote | null, side: "yes" | "no") =>
  before !== null && (now.bid + now.ask - before.bid - before.ask) * (side === "yes" ? 1 : -1) > 1e-9;

export function checkEntry(
  now: Book,
  before: Quote | null, // the quote MOMENTUM_MINUTES ago
  bg: Pick<Backdrop, "day" | "today" | "calm">
): { side: "yes" | "no"; price: number; reasons: string[] } | { side: null; reasons: string[] } {
  const pick = sideCosting(now, ENTRY_LOW, ENTRY_HIGH);
  if (!pick) return { side: null, reasons: [SKIP.cost] };

  const { side, price } = pick;
  const sign = side === "yes" ? 1 : -1;
  const reasons: string[] = [];
  if (!tightGap(now)) reasons.push(SKIP.gap);
  if (!canFill(now, side, price)) reasons.push(SKIP.size);
  if (!rising(now, before, side)) reasons.push(SKIP.rising);
  if (bg.day * sign <= 0 || bg.today * sign <= 0) reasons.push(SKIP.trend);
  if (!bg.calm) reasons.push(SKIP.calm);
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

// Side experiments, paper traded next to the main bot. Each has its own entry and
// exit, and skips the main bot's day trend and calm checks.
export const EXPERIMENTS: Record<
  "E" | "F" | "G",
  { low: number; high: number; momentum?: boolean; treasuriesOnly?: boolean; exit: ExitPlan }
> = {
  E: { low: ENTRY_LOW, high: ENTRY_HIGH, momentum: true, exit: {} }, // momentum alone
  F: { low: 0.9, high: 0.99, exit: {} }, // heavy favorites
  G: { low: 0.9, high: 0.99, treasuriesOnly: true, exit: {} }, // F's Treasury-rate trades, scored on their own
};

// Experiments that stopped buying. Trades still open need their exit, and the log explains the old ones.
export const RETIRED: Record<"D", ExitPlan> = {
  D: { takeProfit: 0.25 }, // 10c bounce, bought at 8-12c. Stopped Dec 29, 2026
};

export type LivePlanId = keyof typeof EXIT_PLANS | keyof typeof EXPERIMENTS;
export type PlanId = LivePlanId | keyof typeof RETIRED;
const ALL_EXITS: Record<PlanId, ExitPlan> = {
  ...EXIT_PLANS,
  E: EXPERIMENTS.E.exit,
  F: EXPERIMENTS.F.exit,
  G: EXPERIMENTS.G.exit,
  ...RETIRED,
};
export const exitPlan = (id: PlanId): ExitPlan => ALL_EXITS[id];

// What the experiments would buy in one market at ENTRY_MINUTE. `series` is Kalshi's
// name for the market type, such as KX10YRRATE15M.
export function experimentEntries(now: Book, before: Quote | null, series: string) {
  if (!tightGap(now)) return [];
  return (Object.keys(EXPERIMENTS) as (keyof typeof EXPERIMENTS)[]).flatMap((plan) => {
    const e = EXPERIMENTS[plan];
    if (e.treasuriesOnly && !series.endsWith("YRRATE15M")) return [];
    const pick = sideCosting(now, e.low, e.high);
    if (!pick || !canFill(now, pick.side, pick.price) || (e.momentum && !rising(now, before, pick.side))) return [];
    return [{ plan, ...pick }];
  });
}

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

// Claude's $100 (scripts/investing-claude.mjs). Fills whole contracts against the
// real order book, best price first, with the total fee rounded up to the next cent.
export const CLAUDE_START = 100;
export type Level = { price: number; size: number };
const wholeCents = (fee: number) => Math.ceil(fee * 100 - 1e-9) / 100;

// Buys until `budget` runs out, or until the price plus fee reaches `chance`, our own
// estimate of winning. Past that, a contract costs more than we think it's worth.
export function fillBuy(asks: Level[], budget: number, chance: number) {
  let contracts = 0;
  let spent = 0;
  let fees = 0;
  for (const { price, size } of asks.toSorted((a, b) => a.price - b.price)) {
    const fee = takerFee(price);
    if (price + fee >= chance) break;
    let left = Math.floor(size);
    while (left > 0 && spent + price + wholeCents(fees + fee) <= budget + 1e-9) {
      contracts++;
      spent += price;
      fees += fee;
      left--;
    }
    if (left > 0) break; // out of money
  }
  return { contracts, fee: wholeCents(fees), cost: spent + wholeCents(fees) };
}

// What selling every contract would pay right now, or null if there aren't enough buyers.
export function fillSell(bids: Level[], contracts: number): number | null {
  let left = contracts;
  let received = 0;
  let fees = 0;
  for (const { price, size } of bids.toSorted((a, b) => b.price - a.price)) {
    const n = Math.min(left, Math.floor(size));
    left -= n;
    received += n * price;
    fees += n * takerFee(price);
    if (left === 0) return received - wholeCents(fees);
  }
  return null;
}
