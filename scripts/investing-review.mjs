// Read-only report on the live paper bot: is it running, are its results right,
// and how do its trades split by asset, side, price, time and trend.
// Run: node --env-file=.env.local scripts/investing-review.mjs
import { EXPERIMENTS, profit, summarize } from "../lib/investing/rules.ts";

const LAUNCH = Date.parse("2026-12-27T18:00:00Z");
const KALSHI = "https://api.elections.kalshi.com/trade-api/v2";
const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY: key } = process.env;

async function get(url, headers) {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`${res.status} from ${new URL(url).pathname}`);
  return res.json();
}
// Supabase returns at most 1,000 rows at a time.
async function db(path) {
  const rows = [];
  for (let from = 0; ; from += 1000) {
    const page = await get(`${SUPABASE_URL}/rest/v1/${path}&limit=1000&offset=${from}`, { apikey: key, authorization: `Bearer ${key}` });
    rows.push(...page);
    if (page.length < 1000) return rows;
  }
}

const [[state], decisions, trades] = await Promise.all([
  db("investing_state?select=paused,last_tick_at,last_error"),
  db("investing_decisions?select=ticker,open_at,taken,side,price,facts&order=open_at,ticker"),
  db("investing_trades?select=*&order=id"),
]);

// Health
const seen = new Set(decisions.map((d) => Date.parse(d.open_at)));
const missed = [];
for (let t = LAUNCH; t < Date.now() - 6 * 60_000; t += 900_000) if (!seen.has(t)) missed.push(new Date(t).toISOString());
console.log(`Last check ${state.last_tick_at}, paused ${state.paused}, last error ${state.last_error ?? "none"}`);
console.log(`Missed windows since launch: ${missed.length}`, missed.slice(-10).join(" "));

// Results against Kalshi's official outcomes
const done = trades.filter((t) => t.exited_at);
const stuck = trades.filter((t) => !t.exited_at && Date.parse(t.close_at) < Date.now() - 30 * 60_000);
const tickers = [...new Set(done.filter((t) => t.exit_reason === "settled").map((t) => t.ticker))];
const official = new Map();
for (let i = 0; i < tickers.length; i += 100) {
  const { markets } = await get(`${KALSHI}/markets?limit=100&tickers=${tickers.slice(i, i + 100).join(",")}`);
  for (const m of markets) official.set(m.ticker, m.result);
}
const wrong = done.filter((t) => {
  const settled = t.exit_reason === "settled";
  if (settled && !official.has(t.ticker)) return false; // Kalshi archives old markets
  const price = settled ? (official.get(t.ticker) === t.side ? 1 : 0) : t.exit_price;
  return Math.abs(profit(t.entry, { settled, price }) - t.profit) > 1e-9;
});
console.log(`${done.length} finished trades: ${wrong.length} wrong, ${stuck.length} stuck open`);
for (const t of [...wrong, ...stuck]) console.log("  CHECK", t.ticker, t.plan);

const score = (rows) => {
  if (!rows.length) return "none";
  const windows = [...Map.groupBy(rows, (t) => t.open_at).values()];
  const s = summarize(windows.map((w) => ({ trades: w.length, profit: w.reduce((sum, t) => sum + t.profit, 0) })));
  return `${(s.avg * 100).toFixed(1)}% ±${Number.isFinite(s.margin) ? (s.margin * 100).toFixed(1) : "?"} (${s.n})`;
};

console.log("\nExperiments: average profit per $1 trade ±95% margin (trades)");
for (const [plan, e] of Object.entries(EXPERIMENTS)) {
  console.log(`  ${plan} ${JSON.stringify(e)}\n    ${score(done.filter((t) => t.plan === plan))}`);
}

// Splits of the main bot
const byTicker = new Map(decisions.map((d) => [d.ticker, d]));
const COMMODITIES = /GOLD|SILVER|PLATINUM|PALLADIUM|COPPER|WTI|BRENT|NATGAS|COFFEE/;
const FINANCIALS = /USD15M|USD[A-Z]{3}15M|RATE15M|INX|NDQ|DJIA/;
const splits = {
  all: () => "everything",
  group: (t) => (COMMODITIES.test(t.ticker) ? "commodities" : FINANCIALS.test(t.ticker) ? "financials" : "crypto"),
  asset: (t) => t.ticker.split("-")[0].slice(2, -3),
  side: (t) => (t.side === "yes" ? "up" : "down"),
  price: (t) => (t.entry < 0.65 ? "55-65c" : "65-75c"),
  "time (ET)": (t) => {
    const h = Number(new Date(t.open_at).toLocaleString("en-US", { timeZone: "America/New_York", hour: "numeric", hourCycle: "h23" }));
    return ["midnight-6am", "6am-noon", "noon-6pm", "6pm-midnight"][Math.floor(h / 6)];
  },
  "day trend": (t) => (Math.abs(byTicker.get(t.ticker).facts.day) < 0.01 ? "under 1%" : "1% or more"),
};
for (const [name, label] of Object.entries(splits)) {
  console.log(`\nBy ${name}: average profit per $1 trade ±95% margin (entries)`);
  for (const [value, rows] of [...Map.groupBy(done.filter((t) => !(t.plan in EXPERIMENTS)), label)].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    const cells = ["A", "B", "C"].map((plan) => `${plan} ${score(rows.filter((t) => t.plan === plan))}`);
    console.log(`  ${value.padEnd(14)} ${cells.join("   ")}`);
  }
}
