import { rest } from "@/lib/personal/db";
import {
  ENTRY_MINUTE,
  EXIT_PLANS,
  LAST_EXPERIMENT_MINUTE,
  MOMENTUM_MINUTES,
  WINDOW,
  backdrop,
  checkEntry,
  exitPlan,
  exitReason,
  experimentEntries,
  profit,
  type Book,
  type PlanId,
  type Quote,
  type Strike,
} from "./rules";

// The paper bot for /investing. Live Kalshi prices, no key, no real orders.
// Supabase pg_cron calls runBot() once a minute through app/api/investing/tick.

const KALSHI = "https://api.elections.kalshi.com/trade-api/v2";
const HISTORY = 200; // past markets per asset, a little over 2 days

type KalshiMarket = {
  ticker: string;
  open_time: string;
  close_time: string;
  strike_type: string;
  floor_strike?: number;
  result: string;
  yes_bid_dollars: string;
  yes_ask_dollars: string;
  yes_bid_size_fp: string;
  yes_ask_size_fp: string;
};

type OpenTrade = {
  id: number;
  ticker: string;
  plan: PlanId;
  side: "yes" | "no";
  open_at: string;
  close_at: string;
  entry: number;
  peak: number;
};

type State = { paused: boolean; strikes: Record<string, [number, number][]> };

const secs = (iso: string) => Date.parse(iso) / 1000;
const iso = (s: number) => new Date(s * 1000).toISOString();
const quote = (m: KalshiMarket): Quote => ({ bid: Number(m.yes_bid_dollars), ask: Number(m.yes_ask_dollars) });
const book = (m: KalshiMarket): Book => ({
  ...quote(m),
  bidSize: Number(m.yes_bid_size_fp),
  askSize: Number(m.yes_ask_size_fp),
});

async function kalshi<T>(path: string): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(KALSHI + path, { cache: "no-store", signal: AbortSignal.timeout(10_000) });
    if (res.ok) return res.json();
    if (attempt === 3 || (res.status !== 429 && res.status < 500)) throw new Error(`Kalshi ${res.status} on ${path.slice(0, 60)}`);
    await new Promise((r) => setTimeout(r, 500 * 2 ** attempt));
  }
}

const patch = (path: string, body: object) =>
  rest(path, { method: "PATCH", body: JSON.stringify(body), prefer: "return=minimal" });

async function checkOpenTrades(now: number) {
  const trades = await rest<OpenTrade[]>(
    "investing_trades?exited_at=is.null&select=id,ticker,plan,side,open_at,close_at,entry,peak"
  );
  if (!trades.length) return 0;
  const tickers = [...new Set(trades.map((t) => t.ticker))].slice(0, 100);
  const { markets } = await kalshi<{ markets: KalshiMarket[] }>(`/markets?limit=100&tickers=${tickers.join(",")}`);
  const byTicker = new Map(markets.map((m) => [m.ticker, m]));

  let closed = 0;
  for (const t of trades) {
    const m = byTicker.get(t.ticker);
    if (!m) continue;
    const row = `investing_trades?id=eq.${t.id}&exited_at=is.null`;

    if (now >= secs(t.close_at)) {
      if (m.result !== "yes" && m.result !== "no") continue; // not settled yet
      const price = m.result === t.side ? 1 : 0;
      await patch(row, {
        exit_price: price,
        exit_reason: "settled",
        exited_at: t.close_at,
        profit: profit(t.entry, { settled: true, price }),
      });
      closed++;
      continue;
    }

    const minute = Math.floor((now - secs(t.open_at)) / 60);
    if (minute <= ENTRY_MINUTE) continue;
    const q = quote(m);
    const bid = t.side === "yes" ? q.bid : 1 - q.ask;
    const peak = Math.max(t.peak, bid);
    const reason = exitReason(exitPlan(t.plan), { entry: t.entry, peak, bid, minutesLeft: WINDOW / 60 - minute });
    if (reason) {
      await patch(row, {
        peak,
        exit_price: bid,
        exit_reason: reason,
        exited_at: iso(now),
        profit: profit(t.entry, { settled: false, price: bid }),
      });
      closed++;
    } else if (peak > t.peak) {
      await patch(row, { peak });
    }
  }
  return closed;
}

// Every up/down market in the current window, with its opening price.
async function currentMarkets(open: number) {
  const found: KalshiMarket[] = [];
  let cursor = "";
  do {
    const page = await kalshi<{ markets: KalshiMarket[]; cursor: string }>(
      `/markets?limit=1000&min_close_ts=${open + WINDOW - 1}&max_close_ts=${open + WINDOW + 1}&cursor=${cursor}`
    );
    found.push(...page.markets);
    cursor = page.cursor;
  } while (cursor);
  return found.filter(
    (m) => /^KX\w+15M-/.test(m.ticker) && m.strike_type === "greater_or_equal" && m.floor_strike && secs(m.open_time) === open
  );
}

// Past opening prices for one asset. Normally we just add the new one. If the last
// window is missing (first run, downtime, or a market reopening), ask Kalshi again.
async function history(series: string, open: number, strike: number, saved: [number, number][]) {
  let past = saved.filter(([t]) => t < open);
  if (past.at(-1)?.[0] !== open - WINDOW) {
    const { markets } = await kalshi<{ markets: KalshiMarket[] }>(
      `/markets?series_ticker=${series}&status=settled&limit=${HISTORY}`
    );
    past = markets
      .filter((m) => m.floor_strike && secs(m.open_time) < open)
      .map((m): [number, number] => [secs(m.open_time), m.floor_strike!])
      .sort((a, b) => a[0] - b[0]);
  }
  return [...past, [open, strike] as [number, number]].slice(-HISTORY);
}

async function lookForTrades(open: number, state: State) {
  const markets = await currentMarkets(open);
  if (!markets.length) return { decisions: 0, taken: 0 };

  const beforeTs = open + (ENTRY_MINUTE - MOMENTUM_MINUTES) * 60;
  const candles = await kalshi<{
    markets: {
      market_ticker: string;
      candlesticks: { end_period_ts: number; yes_bid: { close_dollars: string }; yes_ask: { close_dollars: string } }[];
    }[];
  }>(
    `/markets/candlesticks?market_tickers=${markets.map((m) => m.ticker).join(",")}&start_ts=${beforeTs}&end_ts=${beforeTs}&period_interval=1`
  );
  const before = new Map(
    candles.markets.map((c) => {
      const k = c.candlesticks.find((x) => x.end_period_ts === beforeTs);
      return [c.market_ticker, k ? { bid: Number(k.yes_bid.close_dollars), ask: Number(k.yes_ask.close_dollars) } : null];
    })
  );

  const strikes = { ...state.strikes };
  const decisions = [];
  for (const m of markets) {
    const series = m.ticker.split("-")[0];
    strikes[series] = await history(series, open, m.floor_strike!, strikes[series] ?? []);
    const bg = backdrop(strikes[series].map(([t, strike]): Strike => ({ open: t, strike })));
    const now = book(m);
    const entry = checkEntry(now, before.get(m.ticker) ?? null, bg);
    decisions.push({
      ticker: m.ticker,
      series,
      open_at: iso(open),
      taken: entry.side !== null && entry.reasons.length === 0,
      side: entry.side,
      price: entry.side ? entry.price : null,
      reasons: entry.reasons,
      facts: { bid: now.bid, ask: now.ask, before: before.get(m.ticker) ?? null, ...bg },
    });
  }

  // A market already decided is left alone, so running twice in one minute can't
  // double up. Only rows inserted now come back, and only those become trades.
  const added = await rest<{ ticker: string }[]>("investing_decisions?on_conflict=ticker&select=ticker", {
    method: "POST",
    body: JSON.stringify(decisions),
    prefer: "resolution=ignore-duplicates,return=representation",
  });
  const isNew = new Set(added.map((d) => d.ticker));
  const taken = decisions.filter((d) => d.taken && isNew.has(d.ticker));
  if (taken.length) {
    await rest("investing_trades", {
      method: "POST",
      body: JSON.stringify(
        taken.flatMap((d) =>
          Object.keys(EXIT_PLANS).map((plan) => ({
            ticker: d.ticker,
            plan,
            side: d.side,
            open_at: d.open_at,
            close_at: iso(open + WINDOW),
            entry: d.price,
            peak: d.price,
          }))
        )
      ),
      prefer: "return=minimal",
    });
  }
  await patch("investing_state?id=eq.1", { strikes });
  await tryExperiments(open, ENTRY_MINUTE, markets.filter((m) => isNew.has(m.ticker)), before);
  return { decisions: isNew.size, taken: taken.length };
}

// Buys for the side experiments. A trade needs its market's decision row, so only
// pass markets that have one. Each experiment buys a market once: later tries for
// the same market and plan are ignored by the database.
async function tryExperiments(open: number, minute: number, markets: KalshiMarket[], before: Map<string, Quote | null>) {
  const buys = markets.flatMap((m) =>
    experimentEntries(book(m), before.get(m.ticker) ?? null, minute).map((e) => ({
      ticker: m.ticker,
      plan: e.plan,
      side: e.side,
      open_at: iso(open),
      close_at: iso(open + WINDOW),
      entry: e.price,
      peak: e.price,
    }))
  );
  if (!buys.length) return;
  await rest("investing_trades?on_conflict=ticker,plan", {
    method: "POST",
    body: JSON.stringify(buys),
    prefer: "resolution=ignore-duplicates,return=minimal",
  });
}

export async function runBot(now = Date.now() / 1000) {
  const open = Math.floor(now / WINDOW) * WINDOW;
  const [{ paused }] = await rest<{ paused: boolean }[]>("investing_state?id=eq.1&select=paused");

  const closed = await checkOpenTrades(now);
  let looked = { decisions: 0, taken: 0 };
  const minute = Math.floor((now - open) / 60);
  if (!paused && minute > ENTRY_MINUTE && minute <= LAST_EXPERIMENT_MINUTE) {
    const decided = await rest<{ ticker: string }[]>(`investing_decisions?open_at=eq.${iso(open)}&select=ticker`);
    const known = new Set(decided.map((d) => d.ticker));
    await tryExperiments(open, minute, (await currentMarkets(open)).filter((m) => known.has(m.ticker)), new Map());
  }
  if (!paused && minute === ENTRY_MINUTE) {
    const [state] = await rest<State[]>("investing_state?id=eq.1&select=paused,strikes");
    looked = await lookForTrades(open, state);
    if (open % 86400 === 0) {
      // Skipped markets that nothing traded, older than 30 days
      await rest("rpc/investing_cleanup", { method: "POST", body: "{}", prefer: "return=minimal" });
    }
  }
  return { paused, closed, ...looked };
}
