import {
  CALM_HIGH,
  CALM_LOW,
  ENTRY_MINUTE,
  ENTRY_HIGH,
  ENTRY_LOW,
  EXPERIMENTS,
  MAX_SPREAD,
  MOMENTUM_MINUTES,
  SKIP,
  exitPlan,
  takerFee,
  type Backdrop,
  type Book,
  type PlanId,
  type Quote,
} from "./rules.ts";

// Plain-English math behind one saved decision or trade, for the /investing log.
// Pass or fail comes from the reasons the bot saved at the time, not a re-check.

// Decisions before Dec 28, 2026 don't have the sizes, prices and swing.
export type Facts = Quote & { before: Quote | null } & Pick<Backdrop, "day" | "today" | "calm"> &
  Partial<Pick<Book, "bidSize" | "askSize"> & Pick<Backdrop, "price" | "dayAgo" | "midnight" | "swing">>;

// One strategy as a flow chart, top to bottom, built from the numbers the bot trades with.
export type Flow = {
  start: string;
  gates: { ask: string; no: string }[]; // every answer has to be yes to buy
  checks?: { ask: string; sell: string }[]; // asked every minute, in this order. Left out if the chart ends at the buy
  note?: string;
};

export function strategyFlow(id: PlanId): Flow & { checks: NonNullable<Flow["checks"]> } {
  const e = id in EXPERIMENTS ? EXPERIMENTS[id as keyof typeof EXPERIMENTS] : null;
  const last = e?.lastMinute ?? ENTRY_MINUTE;
  const retries = last > ENTRY_MINUTE;
  const gates = [
    `Does up or down cost ${cents(e?.low ?? ENTRY_LOW)} to just under ${cents(e?.high ?? ENTRY_HIGH)}? That's the side to buy.`,
    `Is the gap between the buy and sell price ${cents(MAX_SPREAD)} or less?`,
    "Is enough on offer to fill the whole $1?",
  ];
  if (!e || e.momentum) gates.push(`Has that side's price risen in the last ${MOMENTUM_MINUTES} minutes?`);
  if (!e) {
    gates.push(
      "Has the asset moved that way since a day ago, and since midnight ET?",
      `Did the last 4 hours move ${CALM_LOW}× to ${CALM_HIGH}× as much as usual for the past 2 days?`
    );
  }

  const x = exitPlan(id);
  const whole = (n: number) => `${Math.round(n * 100)}%`;
  const checks = []; // same order as exitReason() in rules.ts
  if (x.stop) checks.push({ ask: `Down ${whole(x.stop)} or more?`, sell: "Sell" });
  if (x.trail) checks.push({ ask: `Was it up ${whole(x.trail.from)} or more, and now back to up ${whole(x.trail.to)} or less?`, sell: "Sell" });
  if (x.takeProfit) checks.push({ ask: `Can it sell for ${cents(x.takeProfit)} or more?`, sell: "Sell" });
  if (x.sellGreenLastMinute) checks.push({ ask: "One minute left, and up at all?", sell: "Sell" });

  return {
    start: retries ? `Any open 15-minute market, every minute from ${ENTRY_MINUTE} to ${last}` : `Any open 15-minute market, ${ENTRY_MINUTE} minutes in`,
    gates: gates.map((ask) => ({ ask, no: retries ? "Next minute" : "Skip" })),
    checks,
    note: [
      retries && `It buys a market once at most. After minute ${last}, it skips the market.`,
      checks.length > 0 && "It only looks once a minute, so a sale can land past its limit.",
    ].filter(Boolean).join(" "),
  };
}

export type Gate = { name: string; status: "pass" | "fail" | "not checked"; math: string };

const cents = (n: number) => `${Number((n * 100).toFixed(2))}¢`;
const signed = (n: number) => `${n < 0 ? "−" : "+"}${Math.abs(n * 100).toFixed(2)}`;
const pct = (n: number) => `${signed(n)}%`;
const num = (n: number) => n.toLocaleString("en-US", { maximumSignificantDigits: 7 });
const OLD = "The bot didn't save this number yet back then.";

export function explainEntry(d: {
  side: "yes" | "no" | null;
  price: number | null;
  reasons: string[];
  facts: Facts;
}): Gate[] {
  const { side, price, reasons, facts: f } = d;
  const range = `${cents(ENTRY_LOW)} up to ${cents(ENTRY_HIGH)}`;
  if (side === null || price === null) {
    return [
      { name: "Price in range", status: "fail", math: `Up cost ${cents(f.ask)}, down cost ${cents(1 - f.bid)}. One has to cost ${range}.` },
      { name: "Everything else", status: "not checked", math: "With no side to buy, the bot stops at the first gate." },
    ];
  }
  const word = side === "yes" ? "up" : "down";
  const way = side === "yes" ? "above 0%" : "below 0%";
  // Halfway between buy and sell, for the side we picked
  const mid = (q: Quote) => (side === "yes" ? (q.bid + q.ask) / 2 : 1 - (q.bid + q.ask) / 2);
  const cost = price + takerFee(price);
  const size = side === "yes" ? f.askSize : f.bidSize;
  const change = (total: number, from: number | null | undefined) =>
    f.price && from ? `${num(from)} → ${num(f.price)} = ${pct(total)}` : pct(total);
  const gate = (name: string, reason: string, math: string): Gate => ({
    name,
    status: reasons.includes(reason) ? "fail" : "pass",
    math,
  });
  return [
    { name: "Price in range", status: "pass", math: `Buying ${word} cost ${cents(price)}. Needs ${range}.` },
    gate("Small buy/sell gap", SKIP.gap, `${cents(f.ask)} − ${cents(f.bid)} = ${cents(f.ask - f.bid)}. Needs ${cents(MAX_SPREAD)} or less.`),
    gate(
      "Enough on offer",
      SKIP.size,
      `$1 ÷ (${cents(price)} + ${cents(takerFee(price))} fee) = ${(1 / cost).toFixed(2)} contracts needed. ` +
        (size === undefined ? OLD : `${num(size)} on offer.`)
    ),
    gate(
      "Momentum",
      SKIP.rising,
      f.before
        ? `The price of ${word} went ${cents(mid(f.before))} → ${cents(mid(f))} in ${MOMENTUM_MINUTES} minutes (${signed(mid(f) - mid(f.before))}¢). Needs to rise.`
        : `No price from ${MOMENTUM_MINUTES} minutes earlier to compare with.`
    ),
    gate(
      "Day trend agrees",
      SKIP.trend,
      `Since a day earlier (or the last price before a break): ${change(f.day, f.dayAgo)}. Since midnight ET: ${change(f.today, f.midnight)}. To buy ${word}, both need to be ${way}.`
    ),
    gate(
      "Normal amount of movement",
      SKIP.calm,
      (f.swing === undefined
        ? OLD
        : f.swing === null
          ? "Not enough history to tell."
          : `The last 4 hours moved ${f.swing.toFixed(2)}× as much as usual for the past 2 days.`) + ` Needs ${CALM_LOW}× to ${CALM_HIGH}×.`
    ),
  ];
}

export type SavedTrade = {
  plan: PlanId;
  entry: number;
  peak: number;
  exit_price: number | null;
  exit_reason: string | null;
  profit: number | null;
};

// Why a trade ended, and how its profit adds up.
export function explainExit(t: SavedTrade): { why: string; math: string } {
  const rule = exitPlan(t.plan);
  const contracts = 1 / (t.entry + takerFee(t.entry));
  const bought = `$1 ÷ (${cents(t.entry)} + ${cents(takerFee(t.entry))} fee) = ${contracts.toFixed(3)} contracts`;
  if (t.exit_price === null || t.profit === null) return { why: `Still open. Best price so far: ${cents(t.peak)}.`, math: `${bought}.` };

  const gain = pct(t.exit_price / t.entry - 1);
  const why: Record<string, string> = {
    settled: t.exit_price === 1 ? "Held to the end and won. Each contract pays $1." : "Held to the end and lost. Contracts pay $0.",
    stop: `Fell from ${cents(t.entry)} to ${cents(t.exit_price)} = ${gain}. The stop is −${(rule.stop ?? 0) * 100}%.`,
    trail: `Peaked at ${cents(t.peak)} = ${pct(t.peak / t.entry - 1)}, then slid to ${cents(t.exit_price)} = ${gain}. Sells once it's been up ${(rule.trail?.from ?? 0) * 100}% and falls back to ${(rule.trail?.to ?? 0) * 100}%.`,
    take_profit: `Reached ${cents(t.exit_price)}. The target is ${cents(rule.takeProfit ?? 0)}.`,
    last_minute: `Up ${gain} with a minute left, so it sold.`,
  };
  const payout =
    t.exit_reason === "settled"
      ? `${contracts.toFixed(3)} × $${t.exit_price}`
      : `${contracts.toFixed(3)} × (${cents(t.exit_price)} − ${cents(takerFee(t.exit_price))} fee)`;
  const total = `${t.profit < 0 ? "−" : "+"}$${Math.abs(t.profit).toFixed(2)}`;
  return { why: why[t.exit_reason!], math: `${bought}. ${payout} − $1 = ${total}.` };
}
