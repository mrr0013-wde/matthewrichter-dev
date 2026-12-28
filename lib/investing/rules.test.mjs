// Run: node --test lib/investing/rules.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { EXIT_PLANS, backdrop, checkEntry, exitReason, playTrade, profit, summarize, takerFee } from "./rules.ts";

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
  assert.deepEqual(backdrop(history.slice(-1)), { day: 0, today: 0, calm: false });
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
