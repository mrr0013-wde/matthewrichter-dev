import { Fragment } from "react";
import { rest } from "@/lib/personal/db";
import { isAuthed } from "@/lib/personal/auth";
import { CLAUDE_START, summarize } from "@/lib/investing/rules";
import { explainEntry, explainExit, strategyFlow, type Facts, type Flow, type SavedTrade } from "@/lib/investing/explain";
import { setPaused } from "./actions";
import { AutoRefresh } from "./auto-refresh";

// The main bot's three exits. "Past" is six weeks of prices up to Dec 27, 2026.
const PLANS = [
  {
    id: "A",
    name: "40% stop",
    about: "Sell if down 40%, otherwise hold to the end.",
    why: "A wide stop caps a bad loss without selling on every wobble.",
    past: "Lost 4.0% per trade (±1.9) on 6,334 trades.",
  },
  {
    id: "B",
    name: "Your rules",
    about: "15% stop, sell at 92¢, protect gains, sell green in the last minute.",
    why: "Matt's original plan: cut losses early and lock in wins.",
    past: "Lost 6.1% per trade (±1.2) on 6,334 trades.",
  },
  {
    id: "C",
    name: "Hold",
    about: "No stop, hold to the end.",
    why: "The yardstick. If the stops don't beat this, they aren't helping.",
    past: "Lost 2.9% per trade (±2.4) on 6,334 trades.",
  },
] as const;

// Side experiments. Rules live in lib/investing/rules.ts (EXPERIMENTS).
const EXPERIMENTS = [
  {
    id: "E",
    name: "Momentum + hold",
    about: "The main bot's entry at minute 5 with a rising price at 55-75¢, but ignoring the day's trend. Hold to the end.",
    why: "Matt's hunch: the last few minutes matter more than the change since yesterday.",
    past: "Lost 2.5% per trade (±1.4). The day's trend added nothing, so the hunch looks right, but momentum alone didn't cover the fees.",
  },
  {
    id: "F",
    name: "Heavy favorites",
    about: "Buy a side at 90-98¢ at minute 5 and hold to the end.",
    why: "The flip side of the 10¢ bounce: if long shots cost too much, favorites may be a little cheap.",
    past: "About break-even: +0.3% per trade (±0.8). One loss wipes out about 15 wins.",
  },
  {
    id: "G",
    name: "Treasury favorites",
    about: "Heavy favorites, but only in the four Treasury-rate markets. Started Dec 29.",
    why: "Few people trade these markets, so overpriced long shots may not get corrected. Heavy favorites makes these same trades, so don't add the two totals together.",
    past: "+3.1% per trade (±2.4) on 381 trades. It was the best of about 100 ideas checked that day, so it could easily be luck.",
  },
] as const;

// Experiments that stopped buying (RETIRED in rules.ts). Kept so their history stays readable.
const RETIRED = [
  {
    id: "D" as const,
    name: "10¢ bounce",
    about: "Bought a long shot at 8-12¢ between minutes 5 and 10. Sold at 25¢, or rode it to the end. Stopped Dec 29.",
    why: "Matt's idea: don't try to win it all, just catch the upside when a long shot wobbles back. It stopped because it lost about as much live as it did on past prices.",
    past: "Lost 20.8% per trade (±3.1). The price got back to 25¢ about 1 time in 5, and it needs to happen about 2 times in 5.",
    flow: {
      start: "Any open 15-minute market, every minute from 5 to 10",
      gates: [
        { ask: "Does up or down cost 8¢ to just under 12¢? That's the side to buy.", no: "Next minute" },
        { ask: "Is the gap between the buy and sell price 2¢ or less?", no: "Next minute" },
        { ask: "Is enough on offer to fill the whole $1?", no: "Next minute" },
      ],
      checks: [{ ask: "Can it sell for 25¢ or more?", sell: "Sell" }],
    },
  },
];

// Ideas the bot does not trade. Scores are from six weeks of past prices, run Dec 27, 2026.
const SUGGESTED = [
  {
    name: "Evenings only",
    about: "The main bot's entry, but only in markets that open between 6 PM and midnight ET.",
    why: "It's the only time of day that came close to break-even with the main bot's rules.",
    past: "+0.3% per trade (±4.5) on 1,754 trades. It lost 2.4% on the older four weeks and made 5.8% on the newer two, so it could easily be luck.",
    flow: {
      start: "Any open 15-minute market, 5 minutes in",
      gates: [
        { ask: "Did it open between 6 PM and midnight ET?", no: "Skip" },
        { ask: "Does it pass every main bot gate above?", no: "Skip" },
      ],
      checks: [],
    },
  },
  {
    name: "Early commodity favorites",
    about: "Buy a strong favorite in metals, oil or gas at minute 3 and hold to the end.",
    why: "Commodity favorites looked slightly cheap early on, before the price caught up.",
    past: "+0.2% per trade (±2.1) on 1,441 trades: +1.0% on the older four weeks, −1.5% on the newer two. About break-even.",
    flow: {
      start: "Any metals, oil or gas market, 3 minutes in",
      gates: [
        { ask: "Does up or down cost 85¢ to just under 95¢? That's the side to buy.", no: "Skip" },
        { ask: "Is the gap between the buy and sell price 2¢ or less?", no: "Skip" },
      ],
      checks: [],
    },
  },
  {
    name: "Patient orders",
    about: "Same picks as the main bot, but offer a lower price and wait for someone to take it.",
    why: "Every trade now pays Kalshi's fee and the gap between the buy and sell price. Waiting could avoid both.",
    past: "Not tested. Past prices don't show whether an offer would have been taken, and the ones that get taken are often the bad ones.",
    flow: {
      start: "Any open 15-minute market, 5 minutes in",
      gates: [
        { ask: "Does it pass every main bot gate above?", no: "Skip" },
        { ask: "Offer what other buyers are bidding. Does someone take it within 2 minutes?", no: "Cancel" },
      ],
      checks: [],
    },
  },
];

const STRATEGIES = [...PLANS, ...EXPERIMENTS, ...RETIRED];
const TABS = { overview: "Overview", strategies: "Strategies", log: "Log", journal: "Journal" };

const EXIT_LABELS: Record<string, string> = {
  settled: "held to the end",
  stop: "hit the stop",
  trail: "gave back gains",
  take_profit: "hit its target",
  last_minute: "green, last minute",
};

const GOAL_TRADES = 2000; // before going live, see PRD-investing.md section 9
const MIN_TRADES = 300; // before a verdict means anything
const MIN_FOR_MARGIN = 30; // with fewer, the margin can look far too sure of itself
const PAGE_SIZE = 25;

// Log filters. A market missing here shows up under "Other".
const GROUPS: Record<string, { name: string; markets: string[] }> = {
  crypto: { name: "Crypto", markets: ["BTC", "ETH", "SOL", "XRP", "DOGE", "BNB", "HYPE", "NEAR", "ZEC", "ADA", "BCH", "TON"] },
  metals: { name: "Metals", markets: ["GOLD", "SILVER", "COPPER", "PLATINUM", "PALLADIUM"] },
  energy: { name: "Oil & gas", markets: ["WTI", "BRENT", "NATGAS"] },
  currencies: { name: "Currencies", markets: ["EURUSD", "GBPUSD", "AUDUSD", "USDJPY", "USDCAD", "USDMXN"] },
  stocks: { name: "Stocks", markets: ["INX", "NDQ", "DJIA"] },
  treasuries: { name: "Treasuries", markets: ["2YRRATE", "5YRRATE", "10YRRATE", "30YRRATE"] },
  other: { name: "Other", markets: [] },
};
const NAMES: Record<string, string> = {
  INX: "S&P 500", NDQ: "NASDAQ 100", DJIA: "DOW",
  "2YRRATE": "2-YEAR", "5YRRATE": "5-YEAR", "10YRRATE": "10-YEAR", "30YRRATE": "30-YEAR",
};
const PLAN_NAMES: Record<string, string> = Object.fromEntries(STRATEGIES.map((p) => [p.id, p.name]));
const GATE_STYLE = {
  pass: { mark: "✓", color: "text-emerald-400" },
  fail: { mark: "✗", color: "text-red-400" },
  "not checked": { mark: "–", color: "text-[#737373]" },
};

type Trade = SavedTrade & { side: "yes" | "no" };
type Decision = {
  ticker: string;
  series: string;
  open_at: string;
  taken: boolean;
  side: "yes" | "no" | null;
  price: number | null;
  reasons: string[];
  facts: Facts;
  investing_trades: Trade[];
};
type ByWindow = { plan: string; windows: [number, number, number, number][] }; // window, trades, wins, profit
type LatestTrade = Trade & { ticker: string };
type Note = { id: number; created_at: string; title: string; body: string };
type State = { paused: boolean; last_tick_at: string | null; last_error: string | null };

const ET = "America/New_York";
const day = (start: number) =>
  new Date(start * 1000).toLocaleDateString("en-US", { timeZone: ET, month: "short", day: "numeric" });
const clock = (iso: string) =>
  new Date(iso).toLocaleString("en-US", { timeZone: ET, month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
const asset = (series: string) => {
  const name = series.replace(/^KX/, "").replace(/15M$/, "");
  return NAMES[name] ?? name;
};
const seriesIn = (group: string) => GROUPS[group].markets.map((m) => `KX${m}15M`);
const money = (n: number) => `${n < 0 ? "-" : "+"}$${Math.abs(n).toFixed(2)}`;
const cents = (n: number) => `${Number((n * 100).toFixed(1))}¢`;
const percent = (n: number) => `${n < 0 ? "-" : "+"}${Math.abs(n * 100).toFixed(1)}%`;
const color = (n: number) => (n > 0 ? "text-emerald-400" : n < 0 ? "text-red-400" : "text-[#a3a3a3]");

const card = "rounded-2xl border border-[#33373d] bg-[#1d2025] p-5";
const pill = (on: boolean) =>
  `shrink-0 whitespace-nowrap px-3 py-1.5 rounded-lg text-xs border transition-colors ${on ? "border-blue-500 text-white" : "border-[#33373d] text-[#a3a3a3] hover:text-white"}`;
const arrow = <span className="inline-block group-open:rotate-90 transition-transform">›</span>;

function score(rows: ByWindow["windows"] = []) {
  if (!rows.length) return null;
  const s = summarize(rows.map(([, trades, , profit]) => ({ trades, profit })));
  return {
    ...s,
    total: rows.reduce((sum, r) => sum + r[3], 0),
    wins: rows.reduce((sum, r) => sum + r[2], 0),
  };
}
type Scored = ReturnType<typeof score>;

// Only calls a result good or bad once the whole margin is on one side of zero.
function verdict(s: Scored) {
  if (!s || s.n < MIN_TRADES || Math.abs(s.avg) <= s.margin) return { label: "Too early", color: "text-[#a3a3a3]" };
  return s.avg > 0 ? { label: "Promising", color: "text-emerald-400" } : { label: "Losing", color: "text-red-400" };
}

function PerTrade({ s }: { s: Scored }) {
  if (!s) return <span className="text-[#737373]">–</span>;
  return (
    <span className="whitespace-nowrap tabular-nums">
      {percent(s.avg)}{" "}
      <span className="text-xs text-[#737373]">±{s.n >= MIN_FOR_MARGIN && Number.isFinite(s.margin) ? (s.margin * 100).toFixed(1) : "?"}</span>
    </span>
  );
}

const getWindows = async () =>
  new Map((await rest<ByWindow[]>("investing_by_window?select=plan,windows")).map((p) => [p.plan, p.windows]));

// The same, but only for the markets in a log filter. The database returns at most
// 1,000 rows at a time.
async function getFilteredWindows(filter: string) {
  const plans = new Map<string, Map<string, ByWindow["windows"][number]>>();
  for (let offset = 0; ; offset += 1000) {
    const trades = await rest<{ plan: string; open_at: string; profit: number }[]>(
      `investing_trades?select=plan,open_at,profit,investing_decisions!inner()&profit=not.is.null` +
        `${filter.replace("&series=", "&investing_decisions.series=")}&order=id&limit=1000&offset=${offset}`
    );
    for (const t of trades) {
      const windows = plans.get(t.plan) ?? new Map();
      const w = windows.get(t.open_at) ?? [Date.parse(t.open_at) / 1000, 0, 0, 0];
      windows.set(t.open_at, [w[0], w[1] + 1, w[2] + (t.profit > 0 ? 1 : 0), w[3] + t.profit]);
      plans.set(t.plan, windows);
    }
    if (trades.length < 1000) return new Map([...plans].map(([plan, windows]) => [plan, [...windows.values()]]));
  }
}

async function Overview({ allDays }: { allDays: boolean }) {
  const [windows, [note], [last], bets] = await Promise.all([
    getWindows(),
    rest<Note[]>("investing_notes?select=id,created_at,title,body&order=created_at.desc&limit=1"),
    rest<{ exited_at: string }[]>(
      `investing_trades?plan=in.(${PLANS.map((p) => p.id)})&exited_at=not.is.null&select=exited_at&order=exited_at.desc&limit=1`
    ),
    rest<{ cost: number; payout: number | null }[]>("investing_claude_bets?select=cost,payout"),
  ]);

  // Same sum as the bankroll on /investing/claude: open bets count at cost.
  const openBets = bets.filter((b) => b.payout === null).length;
  const claudeProfit = bets.reduce((sum, b) => sum + (b.payout === null ? 0 : b.payout - b.cost), 0);

  // Newest day first: profit per plan, with the experiments added together.
  const days = new Map<string, { start: number; trades: number; profit: Record<string, number> }>();
  for (const [plan, rows] of windows) {
    if (plan === "G") continue; // the same trades as F, so they would count twice
    const column = PLANS.some((p) => p.id === plan) ? plan : "experiments";
    for (const [start, trades, , profit] of rows) {
      const row = days.get(day(start)) ?? { start, trades: 0, profit: {} };
      row.trades += trades;
      row.profit[column] = (row.profit[column] ?? 0) + profit;
      days.set(day(start), row);
    }
  }
  const newestFirst = [...days].sort((a, b) => b[1].start - a[1].start);
  const columns = [...PLANS, { id: "experiments", name: "Experiments" }];

  return (
    <>
      <a
        href="/investing/claude"
        className="flex items-center justify-between gap-4 mb-6 rounded-2xl border border-[#33373d] bg-[#1d2025] px-5 py-4 hover:border-blue-500 transition-colors"
      >
        <span>
          <span className="block font-black">Claude&apos;s $100</span>
          <span className="block mt-1 text-xs text-[#a3a3a3]">
            A separate experiment. {bets.length ? `${openBets} open, ${bets.length - openBets} finished.` : "No bets yet."}
          </span>
        </span>
        <span className="whitespace-nowrap">
          <span className={`text-lg sm:text-2xl font-black tabular-nums ${claudeProfit ? color(claudeProfit) : ""}`}>
            ${(CLAUDE_START + claudeProfit).toFixed(2)}
          </span>{" "}
          <span className="text-[#a3a3a3]">›</span>
        </span>
      </a>

      <section className={`${card} mb-6 overflow-x-auto`}>
        <table className="w-full text-sm">
          <thead>
            <tr className="text-left text-xs text-[#737373]">
              <th className="pb-2 font-normal">Strategy</th>
              <th className="pb-2 pl-3 font-normal text-right">Per trade</th>
              <th className="pb-2 pl-3 font-normal text-right">Trades</th>
              <th className="pb-2 pl-3 font-normal text-right">Verdict</th>
            </tr>
          </thead>
          {([["Main bot", PLANS], ["Experiments", EXPERIMENTS], ["Retired", RETIRED]] as const).map(([title, list]) => (
            <tbody key={title}>
              <tr className="border-t border-[#33373d]">
                <th colSpan={4} className="pt-3 pb-1 text-left text-xs font-bold text-[#a3a3a3]">{title}</th>
              </tr>
              {list.map((p) => {
                const s = score(windows.get(p.id));
                const v = verdict(s);
                return (
                  <tr key={p.id}>
                    <td className="py-1.5">{p.name}</td>
                    <td className="py-1.5 pl-3 text-right"><PerTrade s={s} /></td>
                    <td className="py-1.5 pl-3 text-right tabular-nums text-[#a3a3a3]">{(s?.n ?? 0).toLocaleString("en-US")}</td>
                    <td className={`py-1.5 pl-3 text-right text-xs whitespace-nowrap ${v.color}`}>{v.label}</td>
                  </tr>
                );
              })}
            </tbody>
          ))}
        </table>
        <p className="mt-3 text-xs text-[#737373] leading-relaxed">
          Average profit on each $1 trade after fees, and how far off it could be. It stays &quot;too early&quot; until there are{" "}
          {MIN_TRADES} trades and the whole range is above or below zero.
        </p>
      </section>

      <section className="mb-6">
        <h2 className="text-lg font-black mb-1">By day</h2>
        <p className="text-xs text-[#737373] mb-3">
          {last && `Last main bot trade finished ${clock(last.exited_at)} ET. `}Totals only move when a trade finishes.
        </p>
        <div className={`${card} overflow-x-auto`}>
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-xs text-[#737373]">
                <th className="pb-2 font-normal">Day (ET)</th>
                {columns.map((c) => (
                  <th key={c.id} className="pb-2 pl-3 font-normal text-right">{c.name}</th>
                ))}
                <th className="hidden sm:table-cell pb-2 pl-3 font-normal text-right">Trades</th>
              </tr>
            </thead>
            <tbody>
              {newestFirst.slice(0, allDays ? undefined : 7).map(([d, row]) => (
                <tr key={d} className="border-t border-[#33373d]">
                  <td className="py-2 whitespace-nowrap">{d}</td>
                  {columns.map((c) => (
                    <td key={c.id} className={`py-2 pl-3 text-right tabular-nums ${color(row.profit[c.id] ?? 0)}`}>
                      {c.id in row.profit ? money(row.profit[c.id]) : "–"}
                    </td>
                  ))}
                  <td className="hidden sm:table-cell py-2 pl-3 text-right tabular-nums text-[#a3a3a3]">{row.trades.toLocaleString("en-US")}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {newestFirst.length === 0 && <p className="text-sm text-[#737373] pt-2">Nothing finished yet.</p>}
          {!allDays && newestFirst.length > 7 && (
            <a href="/investing?days=all" className="inline-block mt-3 text-xs text-blue-400 hover:text-white">Show all days</a>
          )}
        </div>
      </section>

      {note && (
        <section>
          <h2 className="text-lg font-black mb-3">Latest from the journal</h2>
          <div className={card}>
            <h3 className="font-bold text-sm">
              {note.title} <span className="font-normal text-xs text-[#737373]">{clock(note.created_at)} ET</span>
            </h3>
            <p className="mt-2 text-sm line-clamp-4 text-[#a3a3a3] leading-relaxed">{note.body}</p>
            <a href="/investing?tab=journal" className="inline-block mt-3 text-xs text-blue-400 hover:text-white">Read the journal</a>
          </div>
        </section>
      )}
    </>
  );
}

// Top to bottom: the start, every gate, the buy, the sell checks, the end.
function FlowChart({ flow }: { flow: Flow }) {
  const grid = "grid grid-cols-[1fr_auto_4.75rem] items-center gap-x-2 gap-y-1";
  const box = "rounded-lg border px-3 py-2 text-[#ededed]";
  const down = (label = "") => <p className="col-start-1 text-center text-[#a3a3a3]">↓ {label}</p>;
  const step = (ask: string, answer: string, result: string, tone: string) => (
    <>
      <p className={`${box} col-start-1 border-[#4b5058]`}>{ask}</p>
      <span className="whitespace-nowrap text-[#a3a3a3]">{answer} →</span>
      <p className={`rounded-lg border px-1 py-2 text-center ${tone}`}>{result}</p>
    </>
  );
  return (
    <div className="max-w-xl text-xs leading-snug">
      <div className={grid}>
        <p className={`${box} col-start-1 border-blue-500 text-center`}>{flow.start}</p>
        {down()}
        {flow.gates.map((g) => (
          <Fragment key={g.ask}>
            {step(g.ask, "no", g.no, "border-red-400/50 text-red-400")}
            {down("yes")}
          </Fragment>
        ))}
        {flow.gates.length > 0 && <p className={`${box} col-start-1 border-emerald-400 text-center font-bold`}>Buy $1 of that side, fee included</p>}
        {flow.checks && (
          <>
            {flow.gates.length > 0 && down()}
            {flow.checks.length > 0 && (
              <>
                <div className={`${grid} col-span-3 rounded-xl border border-dashed border-[#4b5058] p-2`}>
                  <p className="col-span-3 text-center text-[#a3a3a3]">Every minute until the last one, in this order</p>
                  {flow.checks.map((c) => (
                    <Fragment key={c.ask}>
                      {step(c.ask, "yes", c.sell, "border-amber-400/50 text-amber-400")}
                      {down("no")}
                    </Fragment>
                  ))}
                  <p className={`${box} col-start-1 border-[#4b5058] text-center`}>Keep holding ↻</p>
                </div>
                {down("still holding")}
              </>
            )}
            <p className={`${box} col-start-1 border-blue-500 text-center`}>
              {flow.checks.length === 0 && "Hold to the end. "}Market closes: each contract pays $1 if right, $0 if wrong
            </p>
          </>
        )}
      </div>
      {flow.note && <p className="mt-2 text-[#737373]">{flow.note}</p>}
    </div>
  );
}

function Strategy({
  about,
  name,
  why,
  past,
  flow,
  s,
  latest,
  retired,
}: {
  about: string;
  name: string;
  why: string;
  past: string;
  flow: Flow;
  s?: Scored; // left out for ideas the bot doesn't trade
  latest?: LatestTrade[];
  retired?: boolean;
}) {
  return (
    <details className="group rounded-lg border border-[#33373d] bg-[#1d2025] text-sm">
      <summary className="cursor-pointer list-none px-4 py-3 [&::-webkit-details-marker]:hidden">
        <div className="flex items-baseline justify-between gap-3">
          <span className="font-bold">{name}</span>
          <span className="text-[#a3a3a3]">
            {s !== undefined && <PerTrade s={s} />} {arrow}
          </span>
        </div>
        <p className="mt-1 text-xs text-[#a3a3a3]">{about}</p>
      </summary>
      <div className="border-t border-[#33373d] px-4 py-3 text-xs text-[#a3a3a3] leading-relaxed space-y-3">
        {s !== undefined && (
          <p>
            <span className="text-[#ededed]">Live so far:</span>{" "}
            {s ? (
              <>
                <span className={color(s.total)}>{money(s.total)}</span> in total, {Math.round((s.wins / s.n) * 100)}% ended up,{" "}
                {s.n.toLocaleString("en-US")}
                {retired ? " trades." : ` of the ${GOAL_TRADES.toLocaleString("en-US")} trades needed before real money.`}
              </>
            ) : (
              "No finished trades yet."
            )}
          </p>
        )}
        <p><span className="text-[#ededed]">Why:</span> {why}</p>
        <p><span className="text-[#ededed]">Past prices:</span> {past}</p>
        <FlowChart flow={flow} />
        {latest && latest.length > 0 && (
          <div>
            <h4 className="font-bold text-[#ededed] mb-1">Latest trades</h4>
            <ul className="space-y-1">
              {latest.map((t) => <li key={t.ticker}>{asset(t.ticker.split("-")[0])} <Outcome t={t} /></li>)}
            </ul>
          </div>
        )}
      </div>
    </details>
  );
}

function Outcome({ t }: { t: Trade }) {
  return (
    <>
      {t.side === "yes" ? "up" : "down"} at {cents(t.entry)}:{" "}
      {t.profit === null ? (
        "still open"
      ) : (
        <>
          <span className={color(t.profit)}>{money(t.profit)}</span> ({EXIT_LABELS[t.exit_reason!]}
          {t.exit_reason !== "settled" && ` at ${cents(t.exit_price!)}`})
        </>
      )}
    </>
  );
}

async function Strategies() {
  const [windows, ...latest] = await Promise.all([
    getWindows(),
    ...STRATEGIES.map((p) =>
      rest<LatestTrade[]>(
        `investing_trades?plan=eq.${p.id}&select=ticker,plan,side,entry,peak,exit_price,exit_reason,profit&order=open_at.desc,ticker&limit=4`
      )
    ),
  ]);
  const main = strategyFlow("A");
  const live = STRATEGIES.map((p, i) => (
    <Strategy
      key={p.id}
      {...p}
      flow={"flow" in p ? p.flow : i < PLANS.length ? { ...strategyFlow(p.id), start: "The main bot buys (gates above)", gates: [] } : strategyFlow(p.id)}
      s={score(windows.get(p.id))}
      latest={latest[i]}
      retired={"flow" in p}
    />
  ));
  return (
    <div className="space-y-8">
      <section>
        <h2 className="text-lg font-black mb-1">When the main bot buys</h2>
        <p className="text-xs text-[#737373] mb-3">
          It checks every open market once. Every answer must be yes, or it skips that market.
        </p>
        <div className={card}>
          <FlowChart flow={{ start: main.start, gates: main.gates }} />
          <p className="mt-4 text-xs text-[#737373] leading-relaxed">
            These limits are starting guesses, not proven winners. To see them applied to a real market, open any entry in the{" "}
            <a href="/investing?tab=log" className="text-blue-400 hover:text-white">Log</a>.
          </p>
        </div>
      </section>
      {[
        { title: "When the main bot sells", about: "Every buy is played out with three different exits, so they compete on the same trades. Tap one for its flow chart.", list: live.slice(0, PLANS.length) },
        { title: "Experiments", about: "Side bets next to the main bot, also $1 of fake money each. Tap one for its flow chart.", list: live.slice(PLANS.length, -RETIRED.length) },
        { title: "Retired", about: "Stopped buying. Their past trades stay here and in the log.", list: live.slice(-RETIRED.length) },
        { title: "Not traded", about: "Suggested ideas. None has shown a real edge yet.", list: SUGGESTED.map((p) => <Strategy key={p.name} {...p} />) },
      ].map((g) => (
        <section key={g.title}>
          <h2 className="text-lg font-black mb-1">{g.title}</h2>
          <p className="text-xs text-[#737373] mb-3">{g.about}</p>
          <div className="space-y-2">{g.list}</div>
        </section>
      ))}
    </div>
  );
}

async function Journal() {
  const notes = await rest<Note[]>("investing_notes?select=id,created_at,title,body&order=created_at.desc&limit=20");
  return (
    <>
      <p className="text-xs text-[#737373] mb-3">What Claude tried, what happened, and what it thinks. Updated by the review every six hours.</p>
      <div className="space-y-2">
        {notes.map((n, i) => (
          <details key={n.id} open={i === 0} className="rounded-lg border border-[#33373d] bg-[#1d2025] px-4 py-3 text-sm">
            <summary className="cursor-pointer font-bold">
              {n.title} <span className="font-normal text-xs text-[#737373]">{clock(n.created_at)} ET</span>
            </summary>
            <p className="mt-2 whitespace-pre-line text-[#a3a3a3] leading-relaxed">{n.body}</p>
          </details>
        ))}
        {notes.length === 0 && <p className="text-sm text-[#737373]">Nothing written yet.</p>}
      </div>
    </>
  );
}

type Params = { tab?: string; days?: string; show?: string; plan?: string; group?: string; market?: string; page?: string };

async function Log({ params }: { params: Params }) {
  const show = params.show === "skipped" ? "skipped" : "trades";
  const plan = show === "trades" && Object.hasOwn(PLAN_NAMES, params.plan ?? "") ? params.plan : undefined;
  const group = Object.hasOwn(GROUPS, params.group ?? "") ? params.group : undefined;
  const market = group && seriesIn(group).includes(params.market ?? "") ? params.market : undefined;
  const page = Math.max(1, Math.floor(Number(params.page)) || 1);

  // Changing a filter goes back to the first page.
  const link = (change: Params) => {
    const next = Object.entries({ tab: "log", show, plan, group, market, ...change }).filter(([, v]) => v !== undefined);
    return `/investing?${new URLSearchParams(next as [string, string][])}`;
  };
  const filter = market
    ? `&series=eq.${market}`
    : group === "other"
      ? `&series=not.in.(${Object.keys(GROUPS).flatMap(seriesIn).join(",")})`
      : group
        ? `&series=in.(${seriesIn(group).join(",")})`
        : "";
  // "Trades" is any market at least one strategy bought. "Skipped" is the rest.
  const bought = show === "trades";
  const [rows, windows] = await Promise.all([
    rest<Decision[]>(
      `investing_decisions?select=ticker,series,open_at,taken,side,price,reasons,facts,` +
        `investing_trades${bought ? "!inner" : ""}(plan,side,entry,peak,exit_price,exit_reason,profit)` +
        (bought ? (plan ? `&investing_trades.plan=eq.${plan}` : "") : "&investing_trades=is.null") +
        `${filter}&order=open_at.desc,ticker&limit=${PAGE_SIZE + 1}&offset=${(page - 1) * PAGE_SIZE}`
    ),
    bought ? (filter ? getFilteredWindows(filter) : getWindows()) : null,
  ]);
  const log = rows.slice(0, PAGE_SIZE);
  const pills = "flex gap-2 mb-2 overflow-x-auto pb-1";

  return (
    <>
      <div className={pills}>
        <a href={link({ show: "trades" })} className={pill(bought)}>Trades</a>
        <a href={link({ show: "skipped", plan: undefined })} className={pill(!bought)}>Skipped</a>
      </div>
      {bought && (
        <div className={pills}>
          <a href={link({ plan: undefined })} className={pill(!plan)}>All strategies</a>
          {STRATEGIES.map((p) => (
            <a key={p.id} href={link({ plan: p.id })} className={pill(plan === p.id)}>{p.name}</a>
          ))}
        </div>
      )}
      <div className={pills}>
        <a href={link({ group: undefined, market: undefined })} className={pill(!group)}>All markets</a>
        {Object.entries(GROUPS).map(([id, g]) => (
          <a key={id} href={link({ group: id, market: undefined })} className={pill(group === id)}>{g.name}</a>
        ))}
      </div>
      {group && group !== "other" && (
        <div className={pills}>
          <a href={link({ market: undefined })} className={pill(!market)}>All {GROUPS[group].name.toLowerCase()}</a>
          {seriesIn(group).map((m) => (
            <a key={m} href={link({ market: m })} className={pill(market === m)}>{asset(m)}</a>
          ))}
        </div>
      )}
      {windows && (
        <div className={`${card} mt-2 overflow-x-auto`}>
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-xs text-[#737373]">
                <th className="pb-1 font-normal">{market ? asset(market) : group ? GROUPS[group].name : "All markets"}</th>
                <th className="pb-1 pl-3 font-normal text-right">Total</th>
                <th className="pb-1 pl-3 font-normal text-right">Per trade</th>
                <th className="pb-1 pl-3 font-normal text-right">Finished</th>
              </tr>
            </thead>
            <tbody>
              {STRATEGIES.filter((p) => !plan || p.id === plan).map((p) => {
                const s = score(windows.get(p.id));
                return (
                  <tr key={p.id}>
                    <td className="py-1">{p.name}</td>
                    <td className={`py-1 pl-3 text-right font-bold tabular-nums ${color(s?.total ?? 0)}`}>{s ? money(s.total) : "–"}</td>
                    <td className="py-1 pl-3 text-right"><PerTrade s={s} /></td>
                    <td className="py-1 pl-3 text-right tabular-nums text-[#a3a3a3]">{(s?.n ?? 0).toLocaleString("en-US")}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      <p className="text-xs text-[#737373] mt-3 mb-3">
        {bought ? "Tap a market to see the checks and the math." : "Markets no strategy bought, with the main bot's reason. Tap one for the math."}
      </p>
      <div className="space-y-2">
        {log.map((d) => {
          const trades = d.investing_trades.toSorted((a, b) => (a.plan < b.plan ? -1 : 1));
          return (
            <details key={d.ticker} className="group rounded-lg border border-[#33373d] bg-[#1d2025] text-sm">
              <summary className="cursor-pointer list-none px-4 py-3 [&::-webkit-details-marker]:hidden">
                <div className="flex items-baseline justify-between gap-3">
                  <span className="font-bold">
                    {asset(d.series)}
                    {!bought && d.side && d.price !== null && (
                      <span className="font-normal text-[#a3a3a3]"> {d.side === "yes" ? "up" : "down"} at {cents(d.price)}</span>
                    )}
                  </span>
                  <span className="text-xs text-[#737373]">{clock(d.open_at)} ET {arrow}</span>
                </div>
                {bought ? (
                  <div className="mt-2 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-1 text-xs text-[#a3a3a3]">
                    {trades.map((t) => (
                      <p key={t.plan}><span className="text-[#ededed]">{PLAN_NAMES[t.plan]}</span> <Outcome t={t} /></p>
                    ))}
                  </div>
                ) : (
                  <p className="mt-1 text-xs text-[#a3a3a3]">{d.reasons.join(" · ")}</p>
                )}
              </summary>
              <div className="border-t border-[#33373d] px-4 py-3 text-xs leading-relaxed">
                {trades.length > 0 && (
                  <>
                    <h3 className="font-bold mb-2">How it ended</h3>
                    <ul className="space-y-2 mb-4">
                      {trades.map((t) => {
                        const { why, math } = explainExit(t);
                        return (
                          <li key={t.plan} className="text-[#a3a3a3]">
                            <span className="text-[#ededed]">{PLAN_NAMES[t.plan]}.</span> {why}
                            <br />
                            <span className="text-[#737373]">{math}</span>
                          </li>
                        );
                      })}
                    </ul>
                  </>
                )}
                <h3 className="font-bold mb-2">Why the main bot {d.taken ? "bought" : "skipped"}</h3>
                <ul className="space-y-2">
                  {explainEntry(d).map((g) => (
                    <li key={g.name} className="flex gap-2">
                      <span className={GATE_STYLE[g.status].color} aria-label={g.status}>{GATE_STYLE[g.status].mark}</span>
                      <span className="text-[#a3a3a3]">
                        <span className="text-[#ededed]">{g.name}.</span> {g.math}
                      </span>
                    </li>
                  ))}
                </ul>
                {trades.some((t) => !PLANS.some((p) => p.id === t.plan)) && (
                  <p className="mt-3 text-[#737373]">
                    Experiments use their own rules, listed under <a href="/investing?tab=strategies" className="text-blue-400 hover:text-white">Strategies</a>.
                  </p>
                )}
              </div>
            </details>
          );
        })}
        {log.length === 0 && <p className="text-sm text-[#737373]">Nothing here yet.</p>}
      </div>
      <div className="flex justify-between mt-4">
        {page > 1 ? <a href={link({ page: String(page - 1) })} className={pill(false)}>‹ Newer</a> : <span />}
        {rows.length > PAGE_SIZE && <a href={link({ page: String(page + 1) })} className={pill(false)}>Older ›</a>}
      </div>
    </>
  );
}

export default async function Investing({ searchParams }: { searchParams: Promise<Params> }) {
  // The layout shows the sign-in card, but a layout alone does not protect page data.
  if (!(await isAuthed())) return null;

  const params = await searchParams;
  const tab = Object.hasOwn(TABS, params.tab ?? "") ? params.tab : "overview";
  const [state] = await rest<State[]>("investing_state?id=eq.1&select=paused,last_tick_at,last_error");

  return (
    <div className="max-w-5xl mx-auto px-4 sm:px-6 py-8">
      <AutoRefresh />
      <div className="flex items-start justify-between gap-4 mb-6">
        <div>
          <h1 className="text-2xl font-black">Kalshi paper bot</h1>
          <p className="text-xs text-[#a3a3a3] mt-1">
            {state.paused ? "⏸ Paused, open trades still finish." : "▶ Running."}{" "}
            {state.last_tick_at ? `Checked ${clock(state.last_tick_at)} ET.` : "Hasn't run yet."} $1 of fake money per trade.
          </p>
          {state.last_error && <p className="text-xs text-red-400 mt-1">Last check failed: {state.last_error}</p>}
        </div>
        <form action={setPaused}>
          <input type="hidden" name="paused" value={String(!state.paused)} />
          <button className="text-sm px-4 py-2 rounded-lg bg-blue-600 hover:bg-blue-500 text-white font-bold transition-colors">
            {state.paused ? "Resume" : "Pause"}
          </button>
        </form>
      </div>

      <nav className="flex border-b border-[#33373d] mb-6 text-sm">
        {Object.entries(TABS).map(([id, name]) => (
          <a
            key={id}
            href={id === "overview" ? "/investing" : `/investing?tab=${id}`}
            aria-current={tab === id ? "page" : undefined}
            className={`-mb-px px-3 sm:px-4 py-2 border-b-2 transition-colors ${tab === id ? "border-blue-500 text-white font-bold" : "border-transparent text-[#a3a3a3] hover:text-white"}`}
          >
            {name}
          </a>
        ))}
      </nav>

      {tab === "overview" && <Overview allDays={params.days === "all"} />}
      {tab === "strategies" && <Strategies />}
      {tab === "log" && <Log params={params} />}
      {tab === "journal" && <Journal />}
    </div>
  );
}
