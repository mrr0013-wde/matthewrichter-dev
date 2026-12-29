# Investing Automation (PRD)

**Date:** 2026-12-26
**Home:** `matthewrichter.dev/investing` (this repo)
**Status:** Paper trading since 2026-12-27. The replay found no profitable rule, and Matt chose to paper trade anyway as an experiment, expecting it to lose.

## 1. Goal

Find out whether a bot can make a profit, after fees, on Kalshi's 15-minute markets.
If it can, trade it live at $1 per trade. If it can't, stop, having lost nothing.

**Riskiest assumption:** that some entry signal beats the trading costs. The M1 replay says no for every price-based rule we tried.

## 2. What the replay found (M1)

79,733 settled markets, Nov 15 to Dec 26, 2026: crypto, commodities, currencies, S&P 500 and Treasury yields.
Rules were picked on the first four weeks, then checked on the last two.

- **4,071 rule combinations tested. Five were profitable on the older weeks. None held up on the newer weeks.**
- The average combination lost about 7% per trade.
- The entry rule in section 5 lost about 6% per trade on the older weeks under every exit plan. On the newer weeks it was near break-even with plans A and C, and lost 4.6% with plan B.
- Exits did not rescue any entry. Across all entries, holding to the end lost 5.4%, the 40% stop 7.2%, and plan B 9.2%.
- Tighter stops do worse. On the momentum entry, against holding: a 50% stop lost 1.0% ±0.7 more per trade, 40% lost 1.2% ±0.8, 30% lost 1.9% ±0.9, 20% lost 2.6% ±1.0 and 10% lost 3.0% ±1.1 (tested Dec 29). About 42% of trades that fell 20% went on to win.
- Waiting for a better price instead of paying the asking price did not help either. It saves the fee, but fills mostly come when the price is moving against us.
- Closest miss: 85-95¢ commodity favorites at minute 3, about +2.7% ±2.4 over all six weeks. It fades by minute 5 and is negative by minute 8, so it is probably luck.

Limits: one price check per minute, no check that enough was on offer at each price, and only rules built from Kalshi's own prices.
The 7% fee formula is confirmed by Kalshi's CFTC filing of Oct 14, 2026.

Rerun it: `node scripts/investing-fetch.mjs`, then `node scripts/investing-replay.mjs`.

## 3. Phase 1 scope

**In**
- Every open 15-minute up/down market: crypto, commodities, currencies, indexes and Treasury yields.
- Paper trades at $1 each, fees included.
- A private page at `/investing`.
- A record of every decision, including the trades it skipped and why.

**Out**
- Real orders and a Kalshi key.
- News and social sentiment.
- "Coin Race" style markets, which have several outcomes instead of up or down.

## 4. How it works

A scheduled job runs once a minute, except in the first 5 minutes of each market, when there is nothing to do:

1. Checks open paper trades against the exit rules, and settles finished ones from Kalshi's official result.
2. At minute 5, reads every open 15-minute up/down market from Kalshi's public price feed (free, no key).
3. Checks each one against the entry rules.
4. Saves each decision with its reason.

It reuses the Supabase schedule → Vercel route pattern that already runs the daily job scan. No new server.

Code: rules in `lib/investing/rules.ts` (shared with the replay), the bot in `lib/investing/bot.ts`, the route in `app/api/investing/tick`.

## 5. Entry rules (starting point)

All must be true. Every threshold here is a first guess for paper trading to test.

| Check | Rule |
|---|---|
| Timing | 5 minutes into the market |
| Price | The side we buy costs 55–75¢ |
| Momentum | That side's price rose over the last 2 minutes |
| Day trend | The asset's move today and since yesterday points the same way |
| Volatility | Recent 15-minute moves are neither unusually flat nor unusually wild versus the last 2 days |
| Cost | The gap between buy and sell price is 2¢ or less, with enough on offer to fill $1 |

One entry per market per exit plan. Day trend and volatility come from Kalshi's own past market prices, so they need no other data source.

## 6. Exit rules

Every entry is paper traded under three exit plans at once, so they compete on identical trades.

| Plan | Stop loss | Other exits |
|---|---|---|
| **A. Suggested** | Down 40% | Otherwise hold to the end |
| **B. Matt's original** | Down 15% | Sell at 92¢. Sell if up 20% and it falls back to up 10%. Sell if green with 1 minute left |
| **C. Baseline** | None | Hold to the end |

**Why 40%:** it lost less than plan B in the replay. Holding to the end (C) lost less than both, so a stop limits the size of a loss but costs money on average.

**A stop is not a guarantee.** The bot checks once a minute, so a fast move can lose more than the stop level, up to the full $1.

Paper trades buy at the asking price and sell at the bid, never at the midpoint.

### Side experiments

Three more $1 paper strategies run next to the main bot. Each has one entry and one exit.
They skip the day trend and volatility checks, and keep the 2¢ gap and $1 fill checks.
Rules: `EXPERIMENTS` in `lib/investing/rules.ts`.

| Plan | Idea | Rule | Six weeks of past prices |
|---|---|---|---|
| **E. Momentum + hold** | Matt's: momentum matters more than the day's change | Main bot's entry without the day trend. Hold | -2.5% ±1.4 per trade |
| **F. Heavy favorites** | The flip side of D | Buy a side at 90-98¢ at minute 5. Hold | +0.3% ±0.8 |
| **G. Treasury favorites** (since 2026-12-29) | Few people trade these, so long shots may stay overpriced | F, only in the four Treasury-rate markets | +3.1% ±2.4 on 381 trades, the best of about 100 slices |

G's trades are also F's trades. Never add the two together.

**D. 10¢ bounce** (Matt's) is retired. It bought a side at 8-12¢ in minutes 5 to 10, sold at 25¢ and otherwise held. It lost 20.8% ±3.1 per trade on past prices and 18.8% ±13.5 on its first 1,063 live trades, so Matt stopped it on 2026-12-29. `RETIRED` in `rules.ts` keeps its exit for the log.

Also tested and not run live: 1,047 cheap-entry, momentum and "bet on the reversal" combinations (none profitable on the older four weeks), and trading Kalshi against Coinbase's price on 11 coins. Gaps of 10¢ or more made 8.4% ±7.1 on the older weeks, then lost 9.3% ±7.8 on the newer two.

End-of-day commodity and stock markets are tested on past prices only, with `scripts/investing-daily.mjs`. The six-hour review may add new fake-money ideas there and in `scripts/investing-ideas.mjs` without asking. It still can't change the live bot, commit or deploy.

Section 9's go-live test applies to each experiment too. With more strategies running, a lucky winner is more likely.

## 7. The page

- **Access:** the existing Google sign-in, which already allows only Matt's account. Every page and data route checks it.
- **Overview tab:** a box that links to Claude's $100 with its balance, then average profit per trade with its margin, trade count and a verdict for every strategy, then profit by day, when the last main bot trade finished, and the latest journal entry. An open page reloads its numbers every minute. The verdict is "Too early" until a strategy has 300 trades and its whole margin is above or below zero.
- **Strategies tab:** the idea, past-price result, live totals, latest trades and a flow chart of the gates and sell checks for each strategy (`strategyFlow` in `lib/investing/explain.ts`, built from the bot's own numbers), plus suggested ideas the bot doesn't trade.
- **Log tab:** every market at least one strategy bought, or every market none did, with the reason. Filter by strategy, type (crypto, metals, oil & gas, currencies, stocks, treasuries), then market. A table totals every finished trade that matches the filters, per strategy. Open a market to see each gate and the profit math (`lib/investing/explain.ts`).
- **Journal tab:** what was tried and what happened, written by the six-hour review.
- **Pause button:** stops new paper trades.

## 8. Data

Four tables in the shared Supabase project, readable only by the server:

- `investing_decisions`: one row per market per 15 minutes, saying taken or skipped and why. Skipped rows are deleted after 30 days, unless an experiment traded them (`investing_cleanup()`).
- `investing_trades`: one row per paper trade per exit plan, with entry, exit and profit after fees.
- `investing_notes`: the journal shown on the page. `scripts/investing-note.mjs` reads and adds entries.
- `investing_state`: one row with the pause switch, the last check, and about 2 days of opening prices per asset.

Minute-by-minute prices are not stored. Kalshi already serves them for free, and they would crowd a database the games share.

## 9. When to go live

All three must be true for one exit plan:

1. At least 2,000 paper trades over at least 2 weeks.
2. Average profit after fees is above zero even at the low end of the margin of error.
3. It stays profitable for one more week with no rule changes. This guards against picking a lucky winner.

If no plan passes after 6 weeks, stop or rethink the entry signal.

**Why 2,000 trades:** single results swing so widely that 300 trades leaves a margin of about ±8%, which would hide any realistic edge.

## 10. Phase 2: live (separate go-ahead)

- Matt creates the Kalshi key, limited to trading with no transfer permission, and turns live trading on himself.
- Decide the daily loss limit and the maximum number of open trades.
- Decide whether checking once a minute is fast enough or the bot needs an always-on server.

## 11. Milestones

1. **M1. Replay tool:** done. Nothing was reliably profitable (section 2).
2. **M2. Paper bot:** built. The minute job, the tables, and tests for the entry, exit, fee and profit math.
3. **M3. Page:** built. `/investing` with scoreboard, log and pause button.
4. **M4. Review:** apply section 9 and decide on Phase 2.

## 12. Risks

- **No edge exists.** The replay points this way. These markets are busy and fast bots trade them.
- **Paper looks better than live.** Real orders can miss or fill at worse prices.
- **Trades overlap.** Coins move together, so ten crypto trades can act like one. The scoreboard's margin of error must group trades from the same 15 minutes.
- **Hosting use.** The job runs about 29,000 times a month. Vercel's free plan includes 1 million calls, 4 hours of processor time and 360 GB-hours of memory. Going over pauses every site on the account, so check usage after the first week.

## 13. Claude's $100 (separate experiment)

- One fake $100 bankroll, given once on Dec 28, 2026. Claude trades it its own way on any Kalshi market and can change strategy daily. It shares no trades, results or journal with the 15-minute bot.
- **Page:** `/investing/claude` shows the bankroll, profit by strategy, every bet with its reason, and daily notes.
- **Script:** `scripts/investing-claude.mjs` places, sells and pays out bets. It fills from Kalshi's real order book, adds the fee, never spends more than the cash left, and limits each event to $20.
- **Data:** `investing_claude_bets` and `investing_claude_notes`.
