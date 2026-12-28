// Claude's $100: one fake bankroll that Claude trades its own way on any Kalshi market.
// Shown on /investing/claude, separate from the 15-minute bot. Real prices, no Kalshi key, no real orders. The script sets the
// price, fee and limits, so Claude only picks the market, side, amount and reason.
//
// See everything, and pay out finished bets:
//   node --env-file=.env.local scripts/investing-claude.mjs
// Buy (chance is Claude's own estimate that this side wins, 0 to 1):
//   node --env-file=.env.local scripts/investing-claude.mjs buy TICKER yes|no DOLLARS CHANCE "Strategy" < reason.txt
// Sell a whole bet early:
//   node --env-file=.env.local scripts/investing-claude.mjs sell ID
// Add a daily note:
//   node --env-file=.env.local scripts/investing-claude.mjs note "Title" < note.txt
import { readFileSync } from "node:fs";
import { CLAUDE_START, fillBuy, fillSell } from "../lib/investing/rules.ts";

const MAX_PER_EVENT = 20; // one wrong forecast can't sink the bankroll
const KALSHI = "https://api.elections.kalshi.com/trade-api/v2";
const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY: key } = process.env;

async function call(url, init) {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`${res.status} from ${new URL(url).pathname}: ${await res.text()}`);
  return res.json();
}
const db = (query, method = "GET", body, table = "bets") =>
  call(`${SUPABASE_URL}/rest/v1/investing_claude_${table}${query}`, {
    method,
    headers: { apikey: key, authorization: `Bearer ${key}`, "content-type": "application/json", prefer: "return=representation" },
    ...(body && { body: JSON.stringify(body) }),
  });
const kalshi = (path) => call(KALSHI + path);
const market = async (ticker) => (await kalshi(`/markets/${ticker}`)).market;

// Buying one side means taking the other side's bids, at $1 minus their price.
async function book(ticker, side) {
  const { orderbook_fp: b } = await kalshi(`/markets/${ticker}/orderbook`);
  const levels = (rows, flip) => (rows ?? []).map(([p, size]) => ({ price: flip ? 1 - Number(p) : Number(p), size: Number(size) }));
  const other = side === "yes" ? "no" : "yes";
  return { bids: levels(b[`${side}_dollars`]), asks: levels(b[`${other}_dollars`], true) };
}

const money = (n) => `${n < 0 ? "-" : ""}$${Math.abs(n).toFixed(2)}`;
const sum = (rows, f) => rows.reduce((total, r) => total + f(r), 0);
const cashIn = (bets) => CLAUDE_START - sum(bets, (b) => b.cost) + sum(bets, (b) => b.payout ?? 0);
const isOpen = (b) => b.closed_at === null;

const [command, ...args] = process.argv.slice(2);
let bets = await db("?select=*&order=id");

if (!command) {
  for (const b of bets.filter(isOpen)) {
    const m = await market(b.ticker);
    if (m.status !== "finalized") continue;
    // Kalshi pays "yes" the settlement value, normally $1 or $0. "No" gets the rest.
    const yes = Number(m.settlement_value_dollars);
    const payout = b.contracts * (b.side === "yes" ? yes : 1 - yes);
    await db(`?id=eq.${b.id}&closed_at=is.null`, "PATCH", { payout, outcome: "settled", closed_at: m.settlement_ts });
  }
  bets = await db("?select=*&order=id");
  const open = bets.filter(isOpen);
  const done = bets.filter((b) => !isOpen(b));
  console.log(`Cash ${money(cashIn(bets))}, in open bets ${money(sum(open, (b) => b.cost))}, finished profit ${money(sum(done, (b) => b.payout - b.cost))} on ${done.length} bets`);
  for (const b of open) {
    const now = fillSell((await book(b.ticker, b.side)).bids, b.contracts);
    console.log(`  OPEN #${b.id} ${b.ticker} ${b.side} x${b.contracts} cost ${money(b.cost)}, sells for ${now === null ? "not enough buyers" : money(now)}, chance ${b.chance}, closes ${b.close_at} | ${b.title} | ${b.strategy}`);
  }
  for (const b of done.slice(-40)) {
    console.log(`  DONE #${b.id} ${b.ticker} ${b.side} x${b.contracts} cost ${money(b.cost)} paid ${money(b.payout)} (${b.outcome}), chance ${b.chance} | ${b.strategy}`);
  }
  for (const n of await db("?select=*&order=created_at.desc&limit=7", "GET", undefined, "notes")) console.log(`\n## ${n.created_at} ${n.title}\n${n.body}`);
} else if (command === "buy") {
  const [ticker, side, dollars, chanceText, strategy] = args;
  const chance = Number(chanceText);
  const reason = readFileSync(0, "utf8").trim();
  if (!["yes", "no"].includes(side) || !(Number(dollars) > 0) || !(chance > 0 && chance < 1) || !strategy || !reason) {
    throw new Error('Usage: buy TICKER yes|no DOLLARS CHANCE "Strategy" < reason.txt');
  }
  const m = await market(ticker);
  if (m.status !== "active") throw new Error(`${ticker} is ${m.status}, not open for trading`);
  const { series } = await kalshi(`/series/${ticker.split("-")[0]}`);
  if (series.fee_type !== "quadratic" || series.fee_multiplier !== 1) throw new Error(`${ticker} has a different fee, which this script can't price`);
  const { event } = await kalshi(`/events/${m.event_ticker}`);
  const inEvent = sum(bets.filter((b) => isOpen(b) && b.event === m.event_ticker), (b) => b.cost);
  const budget = Math.min(Number(dollars), cashIn(bets), MAX_PER_EVENT - inEvent);
  const { contracts, fee, cost } = fillBuy((await book(ticker, side)).asks, budget, chance);
  if (!contracts) throw new Error(`Nothing bought: budget ${money(budget)}, and no price beat a ${chance} chance after the fee`);
  const [bet] = await db("", "POST", {
    ticker,
    event: m.event_ticker,
    title: `${event.title} ${m.yes_sub_title}`,
    side,
    strategy,
    reason,
    chance,
    contracts,
    fee,
    cost,
    close_at: m.close_time,
  });
  console.log(`Bought #${bet.id}: ${contracts} ${side} at ${((100 * (cost - fee)) / contracts).toFixed(1)}c, cost ${money(cost)} with ${money(fee)} in fees`);
} else if (command === "sell") {
  const bet = bets.find((b) => b.id === Number(args[0]) && isOpen(b));
  if (!bet) throw new Error(`No open bet #${args[0]}`);
  const m = await market(bet.ticker);
  if (m.status !== "active") throw new Error(`${bet.ticker} is ${m.status}, not open for trading`);
  const payout = fillSell((await book(bet.ticker, bet.side)).bids, bet.contracts);
  if (payout === null) throw new Error("Not enough buyers to sell the whole bet");
  await db(`?id=eq.${bet.id}&closed_at=is.null`, "PATCH", { payout, outcome: "sold", closed_at: new Date().toISOString() });
  console.log(`Sold #${bet.id} for ${money(payout)}, profit ${money(payout - bet.cost)}`);
} else if (command === "note") {
  const body = readFileSync(0, "utf8").trim();
  if (!args[0] || !body) throw new Error('Usage: note "Title" < note.txt');
  await db("", "POST", { title: args[0], body }, "notes");
  console.log("Added:", args[0]);
} else {
  throw new Error(`Unknown command ${command}`);
}
