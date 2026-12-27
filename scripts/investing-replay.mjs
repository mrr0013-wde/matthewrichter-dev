// Replays entry and exit rules on past Kalshi 15-minute markets.
// Run: node scripts/investing-fetch.mjs   (once, to download prices)
//      node scripts/investing-replay.mjs
// Rules are picked on the older weeks only, then checked on the held-back weeks.
import { readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { EXIT_PLANS, backdrop, checkEntry, playTrade, summarize, takerFee } from "../lib/investing/rules.ts";

const DIR = join(homedir(), ".cache", "investing-replay");
const HOLD_BACK_FROM = Date.parse("2026-12-13T00:00:00Z") / 1000;
const MIN_TRADES = 500;

const MINUTES = [1, 3, 5, 8, 11, 13];
const BANDS = [[0.05, 0.15], [0.15, 0.25], [0.25, 0.45], [0.45, 0.55], [0.55, 0.65], [0.65, 0.75], [0.75, 0.85], [0.85, 0.95]];
const MAX_SPREAD = 0.02 + 1e-9;

const FILTERS = {
  none: () => true,
  "momentum with": (f) => f.momentum > 1e-9,
  "momentum against": (f) => f.momentum < -1e-9,
  "trend with": (f) => f.day > 0 && f.today > 0,
  "trend against": (f) => f.day < 0 && f.today < 0,
  "PRD (momentum+trend+volatility)": (f) => f.momentum > 1e-9 && f.day > 0 && f.today > 0 && f.calm,
};

// Prices for one side. Buying "no" at x is the same as someone selling "yes" at 1 - x.
const sideRow = ([bid, ask, low, high], yes) =>
  yes ? { bid, ask, low } : { bid: 1 - ask, ask: 1 - bid, low: high === null ? null : 1 - high };

const quoted = (r) => r && r[0] !== null && r[1] !== null && r[1] > r[0];

// Every trade we could have made in one market: both sides, each entry minute,
// buying at the asking price ("take") or waiting at the bid ("wait").
function* possibleTrades(m, bg) {
  for (const yes of [true, false]) {
    const rows = m.minutes.map((r) => sideRow(r, yes));
    const won = m.won === yes;
    const sign = yes ? 1 : -1;
    for (const minute of MINUTES) {
      const now = rows[minute - 1];
      if (!quoted(m.minutes[minute - 1]) || now.ask - now.bid > MAX_SPREAD) continue;
      const before = minute >= 3 ? rows[minute - 3] : null;
      const f = {
        momentum: before ? now.bid + now.ask - before.bid - before.ask : 0,
        day: bg.day * sign,
        today: bg.today * sign,
        calm: bg.calm,
      };
      yield { style: "take", minute, f, entry: now.ask, fee: takerFee(now.ask), bids: rows.slice(minute, 14).map((r) => r.bid), won };
      // Waiting at the bid only counts as filled if a later trade went through our
      // price in the next 2 minutes. Series on fee type "quadratic" charge no maker fee.
      const fill = [minute, minute + 1].find((i) => i < 14 && rows[i].low !== null && rows[i].low < now.bid - 1e-9);
      if (fill !== undefined && now.bid > 0) {
        yield { style: "wait", minute, f, entry: now.bid, fee: 0, bids: rows.slice(fill, 14).map((r) => r.bid), won };
      }
    }
  }
}

// rule name -> per period, window start -> { profit, trades }
const results = new Map();
const add = (rule, period, window, profit) => {
  let r = results.get(rule);
  if (!r) results.set(rule, (r = { old: new Map(), recent: new Map() }));
  const w = r[period].get(window);
  if (w) {
    w.profit += profit;
    w.trades++;
  } else r[period].set(window, { profit, trades: 1 });
};
const summary = (byWindow) => summarize([...byWindow.values()]);

// The paper bot's own decision, through the exact function the bot calls.
function playBotRule(m, bg, period) {
  const quote = ([bid, ask]) => ({ bid, ask });
  const now = { ...quote(m.minutes[4]), bidSize: Infinity, askSize: Infinity };
  const entry = checkEntry(now, quote(m.minutes[2]), bg);
  if (!entry.side || entry.reasons.length) return;
  const yes = entry.side === "yes";
  const bids = m.minutes.slice(5, 14).map((r) => sideRow(r, yes).bid);
  for (const [plan, rules] of Object.entries(EXIT_PLANS)) {
    add(`Bot rule | exit ${plan}`, period, m.open, playTrade(rules, entry.price, bids, m.won === yes).profit);
  }
}

let used = 0;
let skipped = 0;
for (const file of readdirSync(DIR).filter((f) => f.endsWith(".json"))) {
  const { category, feeType, feeMultiplier, markets } = JSON.parse(readFileSync(join(DIR, file)));
  if (!markets.length) continue;
  if (feeType !== "quadratic" || feeMultiplier !== 1) throw new Error(`${file}: unexpected fees ${feeType} x${feeMultiplier}`);
  markets.forEach((m, i) => {
    if (!m.minutes.every((r) => r && r[0] !== null && r[1] !== null)) return skipped++;
    used++;
    const period = m.open < HOLD_BACK_FROM ? "old" : "recent";
    const bg = backdrop(markets.slice(Math.max(0, i - 200), i + 1));
    playBotRule(m, bg, period);
    for (const t of possibleTrades(m, bg)) {
      const band = BANDS.find(([lo, hi]) => t.entry >= lo && t.entry < hi);
      if (!band) continue;
      const names = Object.keys(FILTERS).filter((k) => FILTERS[k](t.f));
      for (const [plan, rules] of Object.entries(EXIT_PLANS)) {
        const { profit } = playTrade(rules, t.entry, t.bids, t.won, t.fee);
        for (const name of names) {
          for (const group of ["All", category]) {
            add(`${group} | ${t.style} | min ${t.minute} | ${Math.round(band[0] * 100)}-${Math.round(band[1] * 100)}c | ${name} | exit ${plan}`, period, m.open, profit);
          }
        }
      }
    }
  });
}

const pct = (s) => `${(s.avg * 100).toFixed(1)}% ±${(s.margin * 100).toFixed(1)} (${s.n} trades)`;
const tested = [...results]
  .filter(([rule]) => !rule.startsWith("Bot rule"))
  .map(([rule, r]) => ({ rule, old: summary(r.old), recent: summary(r.recent) }))
  .filter((t) => t.old.n >= MIN_TRADES && t.recent.n >= MIN_TRADES / 4);
const passed = tested.filter((t) => t.old.avg - t.old.margin > 0).sort((a, b) => b.old.avg - b.old.margin - (a.old.avg - a.old.margin));

console.log(`${used} markets replayed, ${skipped} skipped for missing prices, ${tested.length} rules tested`);
console.log(`Average result across all rules, older weeks: ${((tested.reduce((s, t) => s + t.old.avg, 0) / tested.length) * 100).toFixed(1)}%`);

console.log(`\n${passed.length} rules were profitable on the older weeks, even at the low end of their margin:`);
let confirmed = 0;
for (const { rule, old, recent } of passed) {
  const ok = recent.avg - recent.margin > 0;
  if (ok) confirmed++;
  console.log(`${ok ? "HELD UP" : "failed "} | ${rule} | older ${pct(old)} | held-back ${pct(recent)}`);
}
console.log(`\n${confirmed} of ${passed.length} held up. By luck alone, expect about ${(passed.length * 0.025).toFixed(1)} if they were break-even.`);

console.log("\nThe paper bot's rule, by exit plan:");
for (const plan of Object.keys(EXIT_PLANS)) {
  for (const period of ["old", "recent"]) {
    const trades = results.get(`Bot rule | exit ${plan}`)[period];
    console.log(`exit ${plan}, ${period === "old" ? "older weeks" : "held-back"}: ${pct(summary(trades))}`);
  }
}
