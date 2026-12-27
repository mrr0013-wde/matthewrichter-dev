import { rest } from "@/lib/personal/db";
import { isAuthed } from "@/lib/personal/auth";
import { summarize } from "@/lib/investing/rules";
import { setPaused } from "./actions";

const PLANS = [
  { id: "A", name: "40% stop", about: "Sell if down 40%, otherwise hold to the end" },
  { id: "B", name: "Your rules", about: "15% stop, sell at 92¢, protect gains, sell green in the last minute" },
  { id: "C", name: "Hold", about: "No stop, hold to the end" },
] as const;

const EXIT_LABELS: Record<string, string> = {
  settled: "held to the end",
  stop: "hit the stop",
  trail: "gave back gains",
  take_profit: "hit 92¢",
  last_minute: "green, last minute",
};

const GOAL_TRADES = 2000;

type Trade = { plan: string; exit_price: number | null; exit_reason: string | null; profit: number | null };
type Decision = {
  ticker: string;
  series: string;
  open_at: string;
  taken: boolean;
  side: "yes" | "no" | null;
  price: number | null;
  reasons: string[];
  investing_trades: Trade[];
};
type ByWindow = { plan: string; windows: [number, number, number, number][] }; // window, trades, wins, profit
type State = { paused: boolean; last_tick_at: string | null; last_error: string | null };

const ET = "America/New_York";
const day = (ms: number) => new Date(ms).toLocaleDateString("en-US", { timeZone: ET, month: "short", day: "numeric" });
const clock = (iso: string) =>
  new Date(iso).toLocaleString("en-US", { timeZone: ET, month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
const asset = (series: string) => series.replace(/^KX/, "").replace(/15M$/, "");
const money = (n: number) => `${n < 0 ? "-" : "+"}$${Math.abs(n).toFixed(2)}`;
const cents = (n: number) => `${Number((n * 100).toFixed(1))}¢`;
const color = (n: number) => (n > 0 ? "text-emerald-400" : n < 0 ? "text-red-400" : "text-[#a3a3a3]");

const card = "rounded-2xl border border-[#33373d] bg-[#1d2025] p-5";
const pill = (on: boolean) =>
  `px-3 py-1.5 rounded-lg text-xs border transition-colors ${on ? "border-blue-500 text-white" : "border-[#33373d] text-[#a3a3a3] hover:text-white"}`;

export default async function Investing({
  searchParams,
}: {
  searchParams: Promise<{ market?: string; show?: string }>;
}) {
  // The layout shows the sign-in card, but a layout alone does not protect page data.
  if (!(await isAuthed())) return null;

  const params = await searchParams;
  const show = params.show === "skipped" ? "skipped" : "trades";
  const market = /^KX\w+15M$/.test(params.market ?? "") ? params.market! : null;
  const link = (m: string | null, s: string) => `/investing?show=${s}${m ? `&market=${m}` : ""}#log`;

  const [[state], byWindow, log, recent] = await Promise.all([
    rest<State[]>("investing_state?id=eq.1&select=paused,last_tick_at,last_error"),
    rest<ByWindow[]>("investing_by_window?select=plan,windows"),
    rest<Decision[]>(
      `investing_decisions?select=ticker,series,open_at,taken,side,price,reasons,investing_trades(plan,exit_price,exit_reason,profit)` +
        `&taken=is.${show === "trades"}${market ? `&series=eq.${market}` : ""}&order=open_at.desc,ticker&limit=100`
    ),
    rest<{ series: string }[]>("investing_decisions?select=series&order=open_at.desc&limit=1000"),
  ]);
  const windows = new Map(byWindow.map((p) => [p.plan, p.windows]));
  const markets = [...new Set(recent.map((r) => r.series))].sort();

  // Newest day first: profit and trade count per plan.
  const days = new Map<string, Record<string, { profit: number; trades: number }>>();
  for (const [plan, rows] of windows) {
    for (const [start, trades, , profit] of rows) {
      const row = days.get(day(start * 1000)) ?? {};
      const cell = row[plan] ?? { profit: 0, trades: 0 };
      row[plan] = { profit: cell.profit + profit, trades: cell.trades + trades };
      days.set(day(start * 1000), row);
    }
  }
  const newestFirst = [...days].reverse();

  return (
    <div className="max-w-5xl mx-auto px-6 py-10">
      <div className="flex flex-wrap items-start justify-between gap-4 mb-8">
        <div>
          <h1 className="text-3xl font-black mb-1">Kalshi 15-minute paper bot</h1>
          <p className="text-sm text-[#a3a3a3]">Live prices, fake money. $1 per trade, fees included.</p>
          <p className="text-xs text-[#737373] mt-2">
            {state.paused ? "⏸ Paused: no new trades, open ones still finish." : "▶ Looking for trades."}{" "}
            {state.last_tick_at ? `Last check ${clock(state.last_tick_at)} ET.` : "Hasn't run yet."}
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

      <section className="grid grid-cols-1 sm:grid-cols-3 gap-4 mb-10">
        {PLANS.map((p) => {
          const rows = windows.get(p.id) ?? [];
          const s = rows.length ? summarize(rows.map(([, trades, , profit]) => ({ trades, profit }))) : null;
          const total = rows.reduce((sum, r) => sum + r[3], 0);
          const wins = rows.reduce((sum, r) => sum + r[2], 0);
          return (
            <div key={p.id} className={card}>
              <h2 className="font-black">{p.name}</h2>
              <p className="text-xs text-[#737373] mb-3 sm:min-h-8">{p.about}</p>
              <p className={`text-3xl font-black ${color(total)}`}>{s ? money(total) : "–"}</p>
              {s ? (
                <p className="text-xs text-[#a3a3a3] mt-2 leading-relaxed">
                  {(s.avg * 100).toFixed(1)}% per trade{" "}
                  {Number.isFinite(s.margin) ? `±${(s.margin * 100).toFixed(1)}` : "(too early for a margin)"}
                  <br />
                  {Math.round((wins / s.n) * 100)}% ended up · {s.n.toLocaleString("en-US")} of{" "}
                  {GOAL_TRADES.toLocaleString("en-US")} trades
                </p>
              ) : (
                <p className="text-xs text-[#a3a3a3] mt-2">No finished trades yet.</p>
              )}
            </div>
          );
        })}
      </section>

      <section className="mb-10">
        <h2 className="text-lg font-black mb-3">By day</h2>
        <div className={`${card} overflow-x-auto`}>
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-xs text-[#737373]">
                <th className="pb-2 font-normal">Day (ET)</th>
                {PLANS.map((p) => (
                  <th key={p.id} className="pb-2 font-normal text-right">{p.name}</th>
                ))}
                <th className="pb-2 font-normal text-right">Finished trades</th>
              </tr>
            </thead>
            <tbody>
              {newestFirst.map(([d, row]) => (
                <tr key={d} className="border-t border-[#33373d]">
                  <td className="py-2">{d}</td>
                  {PLANS.map((p) => (
                    <td key={p.id} className={`py-2 text-right tabular-nums ${color(row[p.id]?.profit ?? 0)}`}>
                      {row[p.id] ? money(row[p.id].profit) : "–"}
                    </td>
                  ))}
                  <td className="py-2 text-right tabular-nums text-[#a3a3a3]">{row.C?.trades ?? 0}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {newestFirst.length === 0 && <p className="text-sm text-[#737373] pt-2">Nothing finished yet.</p>}
        </div>
      </section>

      <section id="log">
        <h2 className="text-lg font-black mb-3">Log</h2>
        <div className="flex flex-wrap gap-2 mb-2">
          <a href={link(market, "trades")} className={pill(show === "trades")}>Trades</a>
          <a href={link(market, "skipped")} className={pill(show === "skipped")}>Skipped</a>
        </div>
        <div className="flex flex-wrap gap-2 mb-4">
          <a href={link(null, show)} className={pill(!market)}>All markets</a>
          {markets.map((m) => (
            <a key={m} href={link(m, show)} className={pill(market === m)}>{asset(m)}</a>
          ))}
        </div>
        <div className="space-y-2">
          {log.map((d) => (
            <div key={d.ticker} className="rounded-lg border border-[#33373d] bg-[#1d2025] px-4 py-3 text-sm">
              <div className="flex flex-wrap items-baseline gap-x-3">
                <span className="font-bold">{asset(d.series)}</span>
                {d.side && d.price !== null && (
                  <span className="text-[#a3a3a3]">
                    {d.side === "yes" ? "Up" : "Down"} at {cents(d.price)}
                  </span>
                )}
                <span className="ml-auto text-xs text-[#737373]">{clock(d.open_at)} ET</span>
              </div>
              {d.taken ? (
                <div className="mt-2 grid grid-cols-1 sm:grid-cols-3 gap-1 text-xs">
                  {PLANS.map((p) => {
                    const t = d.investing_trades.find((x) => x.plan === p.id);
                    if (!t) return null;
                    return (
                      <p key={p.id} className="text-[#a3a3a3]">
                        {p.name}:{" "}
                        {t.profit === null ? (
                          "still open"
                        ) : (
                          <>
                            <span className={color(t.profit)}>{money(t.profit)}</span> ({EXIT_LABELS[t.exit_reason!]}
                            {t.exit_reason !== "settled" && ` at ${cents(t.exit_price!)}`})
                          </>
                        )}
                      </p>
                    );
                  })}
                </div>
              ) : (
                <p className="mt-1 text-xs text-[#a3a3a3]">{d.reasons.join(" · ")}</p>
              )}
            </div>
          ))}
          {log.length === 0 && <p className="text-sm text-[#737373]">Nothing here yet.</p>}
          {log.length === 100 && <p className="text-xs text-[#737373]">Showing the latest 100.</p>}
        </div>
      </section>
    </div>
  );
}
