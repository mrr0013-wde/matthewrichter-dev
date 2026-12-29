// Run: node --test lib/investing/rules.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { EXIT_PLANS, backdrop, checkEntry, exitPlan, exitReason, experimentEntries, fillBuy, fillSell, playTrade, profit, summarize, takerFee } from "./rules.ts";
import { explainEntry, explainExit, strategyFlow } from "./explain.ts";

const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} != ${b}`);
const at = (bid, over = {}) => ({ entry: 0.5, peak: 0.5, bid, minutesLeft: 8, ...over });

const up = { day: 0.01, today: 0.01, calm: true };
const down = { day: -0.01, today: -0.01, calm: true };
const book = (bid, ask, size = 100) => ({ bid, ask, bidSize: size, askSize: size });

test("buys yes when every entry check passes", () => {
  assert.deepEqual(checkEntry(book(0.6, 0.61), book(0.55, 0.56), up), { side: "yes", price: 0.61, reasons: [] });
});

test("buys no when yes is falling, at one minus the yes bid", () => {
  const e = checkEntry(book(0.35, 0.36), book(0.4, 0.41), down);
  assert.equal(e.side, "no");
  near(e.price, 0.65);
  assert.deepEqual(e.reasons, []);
});

test("skips, with every reason, when checks fail", () => {
  const e = checkEntry(book(0.35, 0.39, 1), book(0.35, 0.39), { ...up, calm: false });
  assert.equal(e.side, "no");
  assert.equal(e.reasons.length, 5);
  assert.equal(checkEntry(book(0.5, 0.51), null, up).side, null);
});

test("an unchanged price never counts as rising, on either side", () => {
  for (const [bid, bg] of [[0.62, up], [0.41, down], [0.33, down], [0.29, down]]) {
    const q = book(bid, bid + 0.01);
    assert.deepEqual(checkEntry(q, q, bg).reasons, ["Price isn't rising"]);
  }
});

test("day trend uses only past prices, and thin history is never calm", () => {
  const open = Date.parse("2026-12-15T17:00:00Z") / 1000;
  const history = Array.from({ length: 200 }, (_, i) => ({
    open: open - (199 - i) * 900,
    strike: 100 + i * 0.1 + (i % 2) * 0.05,
  }));
  const bg = backdrop(history);
  assert.ok(bg.day > 0 && bg.today > 0 && bg.calm);
  const first = backdrop(history.slice(-1));
  assert.deepEqual([first.day, first.today, first.calm, first.swing], [0, 0, false, null]);
});

test("after a weekend, the day trend compares with Friday's last price", () => {
  const friday = Date.parse("2026-12-18T21:45:00Z") / 1000;
  const history = Array.from({ length: 150 }, (_, i) => ({ open: friday - (149 - i) * 900, strike: 100 }));
  const sundayNight = { open: Date.parse("2026-12-20T23:00:00Z") / 1000, strike: 101 };
  const mondayNoon = { open: Date.parse("2026-12-21T17:00:00Z") / 1000, strike: 102 };
  near(backdrop([...history, sundayNight]).day, 0.01);
  near(backdrop([...history, sundayNight]).today, 0.01);
  near(backdrop([...history, sundayNight, mondayNoon]).day, 0.02);
});

test("taker fee matches Kalshi's published example (1.75c at 50c)", () => near(takerFee(0.5), 0.0175));

test("a $1 trade can never lose more than $1, and a win pays no second fee", () => {
  near(profit(0.5, { settled: true, price: 0 }), -1);
  near(profit(0.5, { settled: true, price: 1 }), 1 / 0.5175 - 1);
});

test("buying at 50c and selling at 49c loses about 9% after both fees", () => {
  near(profit(0.5, { settled: false, price: 0.49 }), (0.49 - 0.07 * 0.49 * 0.51) / 0.5175 - 1);
});

test("stops fire exactly at their level", () => {
  assert.equal(exitReason(EXIT_PLANS.A, at(0.31)), null);
  assert.equal(exitReason(EXIT_PLANS.A, at(0.3)), "stop");
  assert.equal(exitReason(EXIT_PLANS.B, at(0.43)), null);
  assert.equal(exitReason(EXIT_PLANS.B, at(0.425)), "stop");
});

test("plan B: up 20% then back to up 10% sells; never reaching 20% does not", () => {
  assert.equal(exitReason(EXIT_PLANS.B, at(0.55, { peak: 0.6 })), "trail");
  assert.equal(exitReason(EXIT_PLANS.B, at(0.55, { peak: 0.59 })), null);
});

test("plan B: sells at 92c, and sells green only in the last minute", () => {
  assert.equal(exitReason(EXIT_PLANS.B, at(0.92, { peak: 0.92 })), "take_profit");
  assert.equal(exitReason(EXIT_PLANS.B, at(0.58, { peak: 0.58, minutesLeft: 1 })), "last_minute");
  assert.equal(exitReason(EXIT_PLANS.B, at(0.58, { peak: 0.58, minutesLeft: 2 })), null);
  assert.equal(exitReason(EXIT_PLANS.B, at(0.48, { minutesLeft: 1 })), null);
});

test("a price gap past the stop sells at the real bid, not the stop level", () => {
  const t = playTrade(EXIT_PLANS.A, 0.6, [0.55, 0.1], true);
  assert.equal(t.reason, "stop");
  near(t.profit, profit(0.6, { settled: false, price: 0.1 }));
});

test("the baseline plan holds through a dip to a winning finish", () => {
  const t = playTrade(EXIT_PLANS.C, 0.6, [0.05, 0.5], true);
  assert.equal(t.reason, "settled");
  assert.ok(t.profit > 0);
});

test("trades in the same window count as one for the margin of error", () => {
  const apart = summarize([1, -1, 1, -1].map((profit) => ({ profit, trades: 1 })));
  const together = summarize([{ profit: 2, trades: 2 }, { profit: -2, trades: 2 }]);
  assert.equal(together.n, 4);
  assert.ok(together.margin > apart.margin);
});

test("Treasury favorites buys what heavy favorites buys, but only in Treasury-rate markets", () => {
  const plans = (now, series) => experimentEntries(now, null, series).map((e) => [e.plan, e.side, Number(e.price.toFixed(4))]);
  for (const series of ["KX2YRRATE15M", "KX5YRRATE15M", "KX10YRRATE15M", "KX30YRRATE15M"]) {
    assert.deepEqual(plans(book(0.94, 0.95), series), [["F", "yes", 0.95], ["G", "yes", 0.95]]);
  }
  assert.deepEqual(plans(book(0.05, 0.06), "KX10YRRATE15M"), [["F", "no", 0.95], ["G", "no", 0.95]]);
  assert.deepEqual(plans(book(0.94, 0.95), "KXBTC15M"), [["F", "yes", 0.95]]);
  assert.deepEqual(plans(book(0.98, 0.99), "KX10YRRATE15M"), []);
});

test("the retired 10c bounce buys nothing, even where it used to", () => {
  assert.deepEqual(experimentEntries(book(0.09, 0.1), null, "KXBTC15M").map((e) => e.plan), ["F"]); // the 91c side
  assert.deepEqual(experimentEntries(book(0.11, 0.119), null, "KXBTC15M"), []);
});

test("a 10c bounce trade that is still open sells at 25c or better, and has no stop", () => {
  const bounce = (bids, won) => playTrade(exitPlan("D"), 0.1, bids, won);
  assert.equal(bounce([0.04, 0.24, 0.25], false).reason, "take_profit");
  near(bounce([0.31], false).profit, profit(0.1, { settled: false, price: 0.31 }));
  near(bounce([0.01, 0.2], false).profit, -1);
});

test("momentum alone ignores the day trend but still needs a rising price", () => {
  const e = (before) => experimentEntries(book(0.6, 0.61), before, "KXBTC15M").map((x) => x.plan);
  assert.deepEqual(e(book(0.55, 0.56)), ["E"]);
  assert.deepEqual(e(book(0.6, 0.61)), []);
  assert.deepEqual(e(null), []);
});

test("experiments skip a wide gap or an order too small to fill $1", () => {
  assert.deepEqual(experimentEntries(book(0.94, 0.97), null, "KXBTC15M"), []);
  assert.deepEqual(experimentEntries(book(0.94, 0.95, 1), null, "KXBTC15M"), []);
});

test("the log marks exactly the gates the bot failed, and shows their numbers", () => {
  const now = book(0.35, 0.39, 1);
  const facts = { ...now, before: book(0.4, 0.41), day: 0.01, today: -0.02, calm: true, price: 101, dayAgo: 100, midnight: 103.06, swing: 1.2 };
  const e = checkEntry(now, facts.before, facts);
  const gates = explainEntry({ ...e, facts });
  assert.equal(gates.filter((g) => g.status === "fail").length, e.reasons.length);
  assert.deepEqual(gates.filter((g) => g.status === "fail").map((g) => g.name), ["Small buy/sell gap", "Enough on offer", "Day trend agrees"]);
  assert.match(gates[3].math, /59.5¢ → 63¢ .*\+3.50¢/);
  assert.match(gates[4].math, /100 → 101 = \+1.00%.*103.06 → 101 = −2.00%/);
});

test("older decisions without the extra numbers still explain themselves", () => {
  const facts = { bid: 0.32, ask: 0.33, before: { bid: 0.34, ask: 0.35 }, day: -0.01, today: -0.02, calm: true };
  const gates = explainEntry({ side: "no", price: 0.68, reasons: [], facts });
  assert.ok(gates.every((g) => g.status === "pass" && !/undefined|NaN/.test(g.math)));
  assert.equal(explainEntry({ side: null, price: null, reasons: ["Neither side costs 55-75¢"], facts })[0].status, "fail");
});

test("exit math in the log adds up to the saved profit", () => {
  const sold = { plan: "B", entry: 0.69, peak: 0.7, exit_price: 0.5, exit_reason: "stop", profit: profit(0.69, { settled: false, price: 0.5 }) };
  assert.match(explainExit(sold).math, /1\.418 × \(50¢ − 1\.75¢ fee\) − \$1 = −\$0\.32/);
  assert.match(explainExit(sold).why, /−27\.54%.*−15%/);
  const won = { ...sold, plan: "A", exit_price: 1, exit_reason: "settled", profit: profit(0.69, { settled: true, price: 1 }) };
  assert.match(explainExit(won).math, /1\.418 × \$1 − \$1 = \+\$0\.42/);
});

test("each flow chart shows that strategy's own gates and sales", () => {
  const gates = (id) => strategyFlow(id).gates.map((g) => g.ask).join();
  const sales = (id) => strategyFlow(id).checks.map((c) => c.ask).join();
  assert.match(gates("B"), /55¢ to just under 75¢.*2¢ or less.*fill.*risen.*day ago.*midnight.*0.5× to 2×/);
  assert.match(sales("A"), /^Down 40% or more\?$/);
  assert.match(sales("B"), /Down 15%.*up 20%.*up 10%.*92¢.*One minute left/);
  assert.equal(sales("C"), "");
  assert.match(gates("E"), /55¢ to just under 75¢.*risen/);
  assert.doesNotMatch(gates("E"), /midnight|as usual/);
  assert.match(gates("F"), /90¢ to just under 99¢/);
  assert.equal(gates("G"), gates("F"));
  assert.match(strategyFlow("G").start, /^Any open Treasury-rate market, 5 minutes in$/);
});

test("when two sell rules are true at once, the bot uses the one higher in the chart", () => {
  // Bought at 50c, peaked at 60c or more. Each price below trips two of plan B's rules.
  const b = (bid, minutesLeft) => exitReason(exitPlan("B"), { entry: 0.5, peak: 0.95, bid, minutesLeft });
  assert.equal(b(0.4, 5), "stop"); // over "trail"
  assert.equal(b(0.52, 1), "trail"); // over "last_minute"
  assert.equal(b(0.93, 1), "take_profit"); // over "last_minute"
});

test("Claude's buys take the cheapest contracts first and stay within budget, fee included", () => {
  const asks = [{ price: 0.3, size: 100 }, { price: 0.25, size: 10.9 }];
  // 10 at 25c and 7 at 30c is $4.60, plus a 24c fee. One more would pass $5.
  const b = fillBuy(asks, 5, 0.6);
  assert.equal(b.contracts, 17);
  near(b.fee, 0.24);
  near(b.cost, 4.84);
  assert.equal(fillBuy(asks, 0.2, 0.6).contracts, 0);
  assert.equal(fillBuy(asks, -5, 0.6).contracts, 0);
});

test("Claude never pays more than its own estimate, counting the fee", () => {
  const asks = [{ price: 0.25, size: 10 }, { price: 0.3, size: 100 }];
  assert.equal(fillBuy(asks, 50, 0.31).contracts, 10); // 30c plus a 1.5c fee is over 31c
  assert.equal(fillBuy(asks, 50, 0.26).contracts, 0);
});

test("Claude's early sales take the best bids first, minus the fee, and need enough buyers", () => {
  const bids = [{ price: 0.4, size: 5 }, { price: 0.5, size: 5 }];
  near(fillSell(bids, 8), 2.5 + 1.2 - 0.14); // fees of 8.75c and 5.04c, rounded up
  assert.equal(fillSell(bids, 11), null);
});
