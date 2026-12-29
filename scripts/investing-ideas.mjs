// The idea list for the /investing paper bot. Every idea gets the date it was
// written down, and only markets after that date count as a fair test of it.
// Ideas that already run live as experiments are in EXPERIMENTS (lib/investing/rules.ts).
// Run: node scripts/investing-fetch.mjs && node scripts/investing-ideas.mjs
//
// pick(f) returns the side to buy ("yes" or "no") or null to skip. It only sees
// what the bot could know at minute 5. Never edit an idea after seeing its fair
// test: add a new one with a new date.
import { readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { ENTRY_MINUTE, EXIT_PLANS, MOMENTUM_MINUTES, backdrop, checkEntry, playTrade, summarize } from "../lib/investing/rules.ts";

const DIR = join(homedir(), ".cache", "investing-replay");

// f.bot is the side the live bot would buy, or null.
const IDEAS = [
  { name: "Live bot, no changes", added: "2026-12-28T01:00Z", pick: (f) => f.bot },
  { name: "Only when the day's move is under 1%", added: "2026-12-28T01:00Z", pick: (f) => (Math.abs(f.day) < 0.01 ? f.bot : null) },
  { name: "Only when the day's move is 1% or more", added: "2026-12-28T01:00Z", pick: (f) => (Math.abs(f.day) >= 0.01 ? f.bot : null) },
  { name: "Only entries at 65-75c", added: "2026-12-28T01:00Z", pick: (f) => (f.price >= 0.65 ? f.bot : null) },
  { name: "Only buy down", added: "2026-12-28T01:00Z", pick: (f) => (f.bot === "no" ? "no" : null) },
  { name: "Only 6pm to midnight ET", added: "2026-12-28T01:00Z", pick: (f) => (f.hour >= 18 ? f.bot : null) },
  { name: "Crypto only", added: "2026-12-28T01:00Z", pick: (f) => (f.category === "Crypto" ? f.bot : null) },
  { name: "Buy the other side of the bot's pick", added: "2026-12-28T01:00Z", pick: (f) => (f.bot ? (f.bot === "yes" ? "no" : "yes") : null) },
  // People tend to overpay for long shots, so near-certain sides may be slightly cheap. Ignores the bot's other rules.
  { name: "Heavy favorites at 90-99c", added: "2026-12-28T02:18Z", pick: (f) => (f.ask - f.bid > 0.0201 ? null : f.ask >= 0.9 && f.ask < 0.99 ? "yes" : 1 - f.bid >= 0.9 && 1 - f.bid < 0.99 ? "no" : null) },
  // People may overpay for a move to keep going, leaving favorites that reverse the last 15 minutes slightly cheap.
  // The asset's current price is dayAgo x (1 + day), because f.price is the contract price.
  {
    name: "Heavy favorites at 90-99c, against the last 15-minute move",
    added: "2026-12-28T05:33Z",
    pick: (f) => {
      const last = f.previous.at(-1);
      if (f.ask - f.bid > 0.0201 || !f.dayAgo || last?.open !== f.open - 900) return null;
      const move = (f.dayAgo * (1 + f.day)) / last.strike - 1;
      if (f.ask >= 0.9 && f.ask < 0.99) return move < -1e-9 ? "yes" : null;
      return 1 - f.bid >= 0.9 && 1 - f.bid < 0.99 && move > 1e-9 ? "no" : null;
    },
  },
  // After a wild few hours people may expect more wild moves than they get, leaving favorites slightly cheap.
  // f.swing is the size of the last 16 moves against the usual size. 2 is where the live bot calls a market too wild.
  { name: "Heavy favorites at 90-99c, after an unusually wild 4 hours", added: "2026-12-28T23:34Z", pick: (f) => (f.swing === null || f.swing < 2 || f.ask - f.bid > 0.0201 ? null : f.ask >= 0.9 && f.ask < 0.99 ? "yes" : 1 - f.bid >= 0.9 && 1 - f.bid < 0.99 ? "no" : null) },
  // Few people trade the Treasury-rate markets, so overpriced long shots may not get corrected there, leaving favorites slightly cheap.
  { name: "Heavy favorites at 90-99c, Treasury rates only", added: "2026-12-29T17:34Z", pick: (f) => (!f.series.includes("RATE15M") || f.ask - f.bid > 0.0201 ? null : f.ask >= 0.9 && f.ask < 0.99 ? "yes" : 1 - f.bid >= 0.9 && 1 - f.bid < 0.99 ? "no" : null) },
];

const quote = ([bid, ask]) => ({ bid, ask });
const hourET = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "numeric", hourCycle: "h23" });
const results = IDEAS.map(() => ({ before: {}, after: {} }));

for (const file of readdirSync(DIR).filter((f) => f.endsWith(".json"))) {
  const { series, category, markets } = JSON.parse(readFileSync(join(DIR, file)));
  markets.forEach((m, i) => {
    if (!m.minutes.every((r) => r && r[0] !== null && r[1] !== null)) return;
    const now = quote(m.minutes[ENTRY_MINUTE - 1]);
    const bg = backdrop(markets.slice(Math.max(0, i - 200), i + 1));
    const entry = checkEntry(
      { ...now, bidSize: Infinity, askSize: Infinity },
      quote(m.minutes[ENTRY_MINUTE - 1 - MOMENTUM_MINUTES]),
      bg
    );
    const f = {
      series,
      category,
      open: m.open,
      hour: Number(hourET.format(m.open * 1000)),
      ...now,
      ...bg,
      minutes: m.minutes.slice(0, ENTRY_MINUTE), // [yes bid, yes ask, low trade, high trade, volume]
      previous: markets.slice(Math.max(0, i - 8), i).map((p) => ({ open: p.open, strike: p.strike })),
      price: entry.side ? entry.price : null,
      bot: entry.side && !entry.reasons.length ? entry.side : null,
    };
    IDEAS.forEach((idea, n) => {
      const side = idea.pick(f);
      if (!side) return;
      const yes = side === "yes";
      const price = yes ? now.ask : 1 - now.bid;
      if (price <= 0 || price >= 1) return;
      const bids = m.minutes.slice(ENTRY_MINUTE, 14).map(([bid, ask]) => (yes ? bid : 1 - ask));
      const period = results[n][m.open * 1000 < Date.parse(idea.added) ? "before" : "after"];
      for (const [plan, rules] of Object.entries(EXIT_PLANS)) {
        const windows = (period[plan] ??= new Map());
        const w = windows.get(m.open) ?? { profit: 0, trades: 0 };
        w.profit += playTrade(rules, price, bids, m.won === yes).profit;
        w.trades++;
        windows.set(m.open, w);
      }
    });
  });
}

const show = (period) =>
  Object.keys(EXIT_PLANS)
    .map((plan) => {
      if (!period[plan]) return `${plan} no trades`;
      const s = summarize([...period[plan].values()]);
      return `${plan} ${(s.avg * 100).toFixed(1)}% ±${Number.isFinite(s.margin) ? (s.margin * 100).toFixed(1) : "?"} (${s.n})`;
    })
    .join("   ");
IDEAS.forEach((idea, n) => {
  console.log(`${idea.name}\n  before ${idea.added}: ${show(results[n].before)}\n  FAIR TEST after:         ${show(results[n].after)}`);
});
console.log(`\n${IDEAS.length} ideas x 3 exits = ${IDEAS.length * 3} tries. By luck alone, about ${(IDEAS.length * 3 * 0.025).toFixed(1)} would look profitable if all were break-even.`);
