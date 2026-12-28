// Downloads settled Kalshi 15-minute markets and their 1-minute prices for the
// replay (scripts/investing-replay.mjs). Public data, no key needed.
// Run: node scripts/investing-fetch.mjs
// Saves one file per series outside the repo. Each run adds the markets that
// finished since the last one; delete the folder to start over.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const API = "https://api.elections.kalshi.com/trade-api/v2";
const FROM = Date.parse("2026-11-15T00:00:00Z") / 1000; // Kalshi archives older markets elsewhere
const TO = Math.floor(Date.now() / 1000) - 3600; // give Kalshi an hour to post results
const DIR = join(homedir(), ".cache", "investing-replay");

async function get(path) {
  for (let attempt = 0; ; attempt++) {
    let problem;
    try {
      const res = await fetch(API + path, { signal: AbortSignal.timeout(60_000) });
      if (res.ok) return await res.json();
      problem = `${res.status} ${await res.text()}`;
      if (res.status !== 429 && res.status < 500) throw Object.assign(new Error(problem), { fatal: true });
    } catch (err) {
      if (err.fatal || attempt >= 6) throw err;
      problem = err.message;
    }
    if (attempt >= 6) throw new Error(problem);
    await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
  }
}

const secs = (iso) => Date.parse(iso) / 1000;
const num = (v) => (v === undefined || v === null ? null : Number(v));

async function listMarkets(series, from) {
  const out = [];
  let cursor = "";
  do {
    const page = await get(
      `/markets?series_ticker=${series}&status=settled&limit=1000&min_close_ts=${from}&max_close_ts=${TO}&cursor=${cursor}`
    );
    out.push(...page.markets);
    cursor = page.cursor;
  } while (cursor);
  // Up/down markets only: one per window, settled yes or no.
  return out
    .filter((m) => m.strike_type === "greater_or_equal" && (m.result === "yes" || m.result === "no"))
    .map((m) => ({
      ticker: m.ticker,
      open: secs(m.open_time),
      close: secs(m.close_time),
      strike: num(m.floor_strike),
      won: m.result === "yes",
      volume: num(m.volume_fp),
    }))
    .filter((m) => m.close - m.open === 900)
    .sort((a, b) => a.open - b.open);
}

// Kalshi counts markets x minutes covered, so the cheapest request is many
// series over a short stretch: up to 16 series x 6 windows.
const SERIES_PER_GROUP = 16;
const STRETCH = 6 * 900;

function batches(markets) {
  const byStretch = Map.groupBy(markets, (m) => Math.floor(m.open / STRETCH));
  return [...byStretch.values()];
}

// One row per minute 1..15: [yes bid, yes ask, lowest trade, highest trade, volume]
function minutes(market, candles) {
  const rows = Array(15).fill(null);
  for (const c of candles) {
    const i = (c.end_period_ts - market.open) / 60 - 1;
    if (i < 0 || i > 14) continue;
    rows[i] = [
      num(c.yes_bid?.close_dollars),
      num(c.yes_ask?.close_dollars),
      num(c.price?.low_dollars),
      num(c.price?.high_dollars),
      num(c.volume_fp),
    ];
  }
  return rows;
}

mkdirSync(DIR, { recursive: true });
const { series } = await get("/series");
const wanted = series.filter((s) => s.frequency === "fifteen_min" && !s.ticker.endsWith("TEST"));
console.log(`${wanted.length} series`);

for (let g = 0; g < wanted.length; g += SERIES_PER_GROUP) {
  const group = [];
  for (const s of wanted.slice(g, g + SERIES_PER_GROUP)) {
    const file = join(DIR, `${s.ticker}.json`);
    const saved = existsSync(file) ? JSON.parse(readFileSync(file)).markets : [];
    const from = saved.length ? saved.at(-1).close + 1 : FROM;
    group.push({ s, file, saved, markets: await listMarkets(s.ticker, from) });
  }

  const queue = batches(group.flatMap((x) => x.markets));
  await Promise.all(
    Array.from({ length: 3 }, async () => {
      for (let batch = queue.shift(); batch; batch = queue.shift()) {
        const start = Math.min(...batch.map((m) => m.open)) + 60;
        const end = Math.max(...batch.map((m) => m.close));
        const data = await get(
          `/markets/candlesticks?market_tickers=${batch.map((m) => m.ticker).join(",")}` +
            `&start_ts=${start}&end_ts=${end}&period_interval=1`
        );
        const byTicker = new Map(data.markets.map((x) => [x.market_ticker, x.candlesticks]));
        for (const m of batch) m.minutes = minutes(m, byTicker.get(m.ticker) ?? []);
      }
    })
  );

  for (const { s, file, saved, markets } of group) {
    const full = markets.filter((m) => m.minutes.every(Boolean)).length;
    writeFileSync(file + ".tmp", JSON.stringify({ series: s.ticker, category: s.category, feeType: s.fee_type, feeMultiplier: s.fee_multiplier, markets: [...saved, ...markets] }));
    renameSync(file + ".tmp", file);
    console.log(`${s.ticker} (${s.category}): ${markets.length} new markets, ${full} with every minute`);
  }
}
