// Ideas for Kalshi's end-of-day commodity and stock markets, such as "gold above $3,554 at 5 PM".
// The end-of-day twin of investing-fetch.mjs and investing-ideas.mjs. Public data, no key.
// Run: node scripts/investing-daily.mjs
// Downloads newly finished markets to ~/.cache/investing-daily, then scores every idea.
//
// An idea buys at one hour ET and holds to the end. pick(f) returns "yes", "no" or null and only
// sees what was known at that hour. Never edit an idea after seeing its fair test: add a new one.
// Past prices don't show how much was for sale, so check the order book before believing a result.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { summarize, takerFee } from "../lib/investing/rules.ts";

const API = "https://api.elections.kalshi.com/trade-api/v2";
const FROM = Date.parse("2026-11-15T00:00:00Z") / 1000; // Kalshi archives older markets elsewhere
const DIR = join(homedir(), ".cache", "investing-daily");
const MIN_VOLUME = 20; // contracts traded over the market's life
const MAX_SPREAD = 0.03;
const GROUPS = {
  metals: ["KXGOLDD", "KXSILVERD", "KXCOPPERD"],
  energy: ["KXWTI", "KXBRENTD", "KXNATGASD"],
  stocks: ["KXINXU", "KXNASDAQ100U", "KXNASDAQDUD"], // these also have markets that end every hour
};

const favorite = (f) => (f.ask >= 0.9 && f.ask < 0.985 ? "yes" : 1 - f.bid >= 0.9 && 1 - f.bid < 0.985 ? "no" : null);
const IDEAS = [
  // People tend to overpay for long shots, which would leave near-certain sides slightly cheap.
  { name: "Energy favorites at 90-98c", hour: 10, added: "2026-12-30T00:00Z", pick: (f) => (f.group === "energy" ? favorite(f) : null) },
  { name: "Metals favorites at 90-98c", hour: 5, added: "2026-12-30T00:00Z", pick: (f) => (f.group === "metals" ? favorite(f) : null) },
];

async function get(path) {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(API + path, { signal: AbortSignal.timeout(60_000) });
    if (res.ok) return res.json();
    if ((res.status !== 429 && res.status < 500) || attempt >= 7) throw new Error(`${res.status} ${await res.text()}`);
    await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
  }
}
const secs = (iso) => Date.parse(iso) / 1000;
const num = (v) => (v === undefined || v === null ? null : Number(v));

// Adds markets that finished since the last run, each with hourly prices for its last 26 hours:
// [hour end, yes bid, yes ask, volume]
async function update(series) {
  const file = join(DIR, `${series}.json`);
  const saved = existsSync(file) ? JSON.parse(readFileSync(file)).markets : [];
  const known = new Set(saved.map((m) => m.ticker));
  const from = saved.length ? Math.max(...saved.map((m) => m.close)) - 2 * 86400 : FROM; // results can post late
  const fresh = [];
  let cursor = "";
  do {
    const page = await get(`/markets?series_ticker=${series}&status=settled&limit=1000&min_close_ts=${from}&cursor=${cursor}`);
    fresh.push(...page.markets);
    cursor = page.cursor;
  } while (cursor);
  const markets = fresh
    .filter((m) => !known.has(m.ticker) && (m.result === "yes" || m.result === "no") && Number(m.volume_fp) >= MIN_VOLUME)
    .map((m) => ({
      ticker: m.ticker,
      event: m.event_ticker,
      open: secs(m.open_time),
      close: secs(m.close_time),
      type: m.strike_type,
      strike: num(m.floor_strike),
      value: num(m.expiration_value),
      won: m.result === "yes",
      volume: num(m.volume_fp),
    }));
  for (const event of Map.groupBy(markets, (m) => m.event).values()) {
    const end = Math.max(...event.map((m) => m.close));
    for (let i = 0; i < event.length; i += 60) {
      const some = event.slice(i, i + 60);
      const data = await get(
        `/markets/candlesticks?market_tickers=${some.map((m) => m.ticker).join(",")}&start_ts=${end - 26 * 3600}&end_ts=${end}&period_interval=60`
      );
      const byTicker = new Map(data.markets.map((x) => [x.market_ticker, x.candlesticks]));
      for (const m of some) {
        m.hours = (byTicker.get(m.ticker) ?? []).map((c) => [
          c.end_period_ts,
          num(c.yes_bid?.close_dollars),
          num(c.yes_ask?.close_dollars),
          num(c.volume_fp),
        ]);
      }
    }
  }
  const all = [...saved, ...markets];
  writeFileSync(file + ".tmp", JSON.stringify({ series, markets: all }));
  renameSync(file + ".tmp", file);
  return { added: markets.length, all };
}

mkdirSync(DIR, { recursive: true });
const hourET = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "numeric", hourCycle: "h23" });
const dayET = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" });
const results = IDEAS.map(() => ({ before: [], after: [] }));

for (const [group, list] of Object.entries(GROUPS)) {
  for (const series of list) {
    const { added, all } = await update(series);
    console.log(`${series}: ${added} new, ${all.length} saved`);
    for (const m of all) {
      const day = dayET.format(m.close * 1000);
      IDEAS.forEach((idea, n) => {
        // Only the day the market ends, and only prices up to the idea's hour.
        const i = m.hours.findIndex(([t]) => dayET.format(t * 1000) === day && Number(hourET.format(t * 1000)) === idea.hour);
        if (i < 0) return;
        const [time, bid, ask] = m.hours[i];
        if (bid === null || ask === null || !(ask > bid) || ask - bid > MAX_SPREAD + 1e-9) return;
        const side = idea.pick({ series, group, bid, ask, strike: m.strike, hoursLeft: (m.close - time) / 3600, hours: m.hours.slice(0, i + 1) });
        if (!side) return;
        const price = side === "yes" ? ask : 1 - bid;
        if (price <= 0 || price >= 1) return;
        const won = m.won === (side === "yes");
        const profit = (won ? 1 : 0) / (price + takerFee(price)) - 1;
        results[n][m.close * 1000 < Date.parse(idea.added) ? "before" : "after"].push({ day, won, profit });
      });
    }
  }
}

// Everything that ends on one day moves together, so the margin counts days, not trades.
const show = (trades) => {
  if (!trades.length) return "no trades";
  const days = Map.groupBy(trades, (t) => t.day);
  const s = summarize([...days.values()].map((l) => ({ trades: l.length, profit: l.reduce((sum, t) => sum + t.profit, 0) })));
  const lost = trades.filter((t) => !t.won);
  return (
    `${(s.avg * 100).toFixed(1)}% ±${Number.isFinite(s.margin) ? (s.margin * 100).toFixed(1) : "?"} on ${s.n} trades, ${days.size} days. ` +
    `Lost ${lost.length} trades on ${new Set(lost.map((t) => t.day)).size} days`
  );
};
IDEAS.forEach((idea, n) => {
  console.log(`${idea.name}, ${idea.hour}:00 ET\n  before ${idea.added}: ${show(results[n].before)}\n  FAIR TEST after:         ${show(results[n].after)}`);
});
console.log("\nWith few losing days the margin looks far too sure. Don't trust a result with fewer than 5 of them.");
