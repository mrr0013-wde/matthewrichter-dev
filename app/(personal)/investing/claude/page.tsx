import { rest } from "@/lib/personal/db";
import { isAuthed } from "@/lib/personal/auth";
import { CLAUDE_START } from "@/lib/investing/rules";

// Claude's own fake bankroll. scripts/investing-claude.mjs places and settles the bets.

type Bet = {
  id: number;
  placed_at: string;
  title: string;
  side: "yes" | "no";
  strategy: string;
  reason: string;
  chance: number;
  contracts: number;
  fee: number;
  cost: number; // includes the fee
  close_at: string;
  closed_at: string | null;
  payout: number | null; // null while the bet is open
  outcome: "settled" | "sold" | null;
};
type Note = { id: number; created_at: string; title: string; body: string };

const clock = (iso: string) =>
  new Date(iso).toLocaleString("en-US", { timeZone: "America/New_York", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
const money = (n: number) => `${n < 0 ? "-" : "+"}$${Math.abs(n).toFixed(2)}`;
const cents = (n: number) => `${Number((n * 100).toFixed(1))}¢`;
const color = (n: number) => (n > 0 ? "text-emerald-400" : n < 0 ? "text-red-400" : "text-[#a3a3a3]");

const card = "rounded-2xl border border-[#33373d] bg-[#1d2025] p-5";
const arrow = <span className="inline-block group-open:rotate-90 transition-transform">›</span>;

export default async function ClaudesHundred() {
  // The layout shows the sign-in card, but a layout alone does not protect page data.
  if (!(await isAuthed())) return null;

  const [bets, notes] = await Promise.all([
    rest<Bet[]>("investing_claude_bets?select=*&order=placed_at.desc,id.desc"),
    rest<Note[]>("investing_claude_notes?select=*&order=created_at.desc&limit=30"),
  ]);
  const open = bets.filter((b) => b.payout === null);
  const done = bets.filter((b): b is Bet & { payout: number } => b.payout !== null);
  const inBets = open.reduce((sum, b) => sum + b.cost, 0);
  const profit = done.reduce((sum, b) => sum + b.payout - b.cost, 0);
  const strategies = [...Map.groupBy(bets, (b) => b.strategy)];
  const boxes = [
    { name: "Bankroll", value: `$${(CLAUDE_START + profit).toFixed(2)}`, color: color(profit) },
    { name: "Not in bets", value: `$${(CLAUDE_START + profit - inBets).toFixed(2)}`, color: "" },
    { name: "In open bets", value: `$${inBets.toFixed(2)}`, color: "" },
  ];

  return (
    <div className="max-w-5xl mx-auto px-4 sm:px-6 py-8">
      <h1 className="text-2xl font-black mb-1">Claude&apos;s $100</h1>
      <p className="text-sm text-[#a3a3a3] leading-relaxed mb-4">
        {`Claude started with $${CLAUDE_START} of fake money on Dec 28 and can bet on any Kalshi market, any way it likes. It can change its mind every day, and it doesn't have to bet. This is separate from the 15-minute bot.`}
      </p>
      <section className="grid grid-cols-3 gap-2 mb-2">
        {boxes.map((b) => (
          <div key={b.name} className="rounded-2xl border border-[#33373d] bg-[#1d2025] px-3 sm:px-5 py-4">
            <p className="text-xs text-[#737373]">{b.name}</p>
            <p className={`mt-1 text-lg sm:text-2xl font-black tabular-nums ${b.color}`}>{b.value}</p>
          </div>
        ))}
      </section>
      <p className="text-xs text-[#737373] leading-relaxed mb-8">
        Open bets count at what they cost until they finish. Prices come from Kalshi&apos;s real order book, and fees are included.
      </p>

      {strategies.length > 0 && (
        <section className={`${card} mb-8 overflow-x-auto`}>
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-xs text-[#737373]">
                <th className="pb-1 font-normal">Strategy</th>
                <th className="pb-1 pl-3 font-normal text-right">Profit</th>
                <th className="pb-1 pl-3 font-normal text-right">Won</th>
                <th className="pb-1 pl-3 font-normal text-right">Open</th>
              </tr>
            </thead>
            <tbody>
              {strategies.map(([name, all]) => {
                const finished = done.filter((b) => b.strategy === name);
                const total = finished.reduce((sum, b) => sum + b.payout - b.cost, 0);
                return (
                  <tr key={name} className="border-t border-[#33373d]">
                    <td className="py-1.5">{name}</td>
                    <td className={`py-1.5 pl-3 text-right tabular-nums ${color(total)}`}>{finished.length ? money(total) : "–"}</td>
                    <td className="py-1.5 pl-3 text-right tabular-nums text-[#a3a3a3] whitespace-nowrap">
                      {finished.filter((b) => b.payout > b.cost).length} of {finished.length}
                    </td>
                    <td className="py-1.5 pl-3 text-right tabular-nums text-[#a3a3a3]">{all.length - finished.length}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </section>
      )}

      {[{ title: "Open bets", list: open }, { title: "Finished bets", list: done }].map((g) => (
        <section key={g.title} className="mb-8">
          <h2 className="text-lg font-black mb-3">{g.title}</h2>
          <div className="space-y-2">
            {g.list.map((b) => (
              <details key={b.id} className="group rounded-lg border border-[#33373d] bg-[#1d2025] text-sm">
                <summary className="cursor-pointer list-none px-4 py-3 [&::-webkit-details-marker]:hidden">
                  <div className="flex items-baseline justify-between gap-3">
                    <span className="font-bold">{b.title}</span>
                    {b.payout === null ? (
                      <span className="shrink-0 tabular-nums">${b.cost.toFixed(2)} {arrow}</span>
                    ) : (
                      <span className={`shrink-0 tabular-nums ${color(b.payout - b.cost)}`}>{money(b.payout - b.cost)} {arrow}</span>
                    )}
                  </div>
                  <p className="mt-1 text-xs text-[#a3a3a3]">
                    {b.contracts} on {b.side} at {cents((b.cost - b.fee) / b.contracts)} · Claude thinks {Math.round(b.chance * 100)}% · {b.strategy}
                  </p>
                </summary>
                <div className="border-t border-[#33373d] px-4 py-3 text-xs text-[#a3a3a3] leading-relaxed">
                  <p className="whitespace-pre-line">{b.reason}</p>
                  <p className="mt-3 text-[#737373]">
                    Bought {clock(b.placed_at)} ET for ${b.cost.toFixed(2)}, including a ${b.fee.toFixed(2)} fee. Pays ${b.contracts}.00 if it wins.{" "}
                    {b.payout === null
                      ? `Trading closes ${clock(b.close_at)} ET.`
                      : `${b.outcome === "sold" ? "Sold early" : "Finished"} ${clock(b.closed_at!)} ET for $${b.payout.toFixed(2)}.`}
                  </p>
                </div>
              </details>
            ))}
            {g.list.length === 0 && <p className="text-sm text-[#737373]">None yet.</p>}
          </div>
        </section>
      ))}

      <section>
        <h2 className="text-lg font-black mb-3">Daily notes</h2>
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
      </section>
    </div>
  );
}
