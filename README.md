# Predict

A paper-only prediction-market scout. It reads Kalshi and Polymarket US, logs
calls with a probability, and scores them on paper against the market.
Research, not advice.

## Hard rules (enforced in code and tests)

- Paper only. There is no order code. `src/lib/http.ts` sends GET only, and
  `tests/rules.test.ts` fails if any order endpoint or write method appears.
- Keys come only from Vercel environment variables (see `.env.example`). They
  are never logged, shown, or committed.
- Logged records are append-only. A database trigger rejects UPDATE and DELETE
  on every record table (`tests/db.test.ts`).
- Times are shown in Eastern Time.

## Venues (checked against the official docs, 2026-12-01)

- Kalshi: `https://external-api.kalshi.com/trade-api/v2` (docs.kalshi.com)
- Polymarket US (CFTC-regulated US exchange): public data at
  `https://gateway.polymarket.us`, account data at `https://api.polymarket.us`
  (docs.polymarket.us)

## Accounts (checked against the official docs, 2026-12-01)

The Accounts page reads the owner's own balance, open positions and latest
fills from each venue when the page opens (`src/venues/accounts.ts`). It is
kept apart from the paper results: nothing read there is stored or used by the
ledger. Every request is a GET through `src/lib/http.ts`, signed with keys from
Vercel environment variables:

- Kalshi: `KALSHI_API_KEY_ID` and `KALSHI_PRIVATE_KEY` (RSA keys sign with
  RSA-PSS and SHA-256, Ed25519 keys sign directly; the parsed key decides).
  Reads `/portfolio/balance`, `/portfolio/positions` and `/portfolio/fills`.
- Polymarket US: `POLYMARKET_KEY_ID` and `POLYMARKET_SECRET_KEY` (Ed25519, from
  polymarket.us/developer). Reads `/v1/account/balances`,
  `/v1/portfolio/positions` and `/v1/portfolio/activities`. Its docs do not say
  whether a query string is signed, so no query string is sent: the page shows
  the first page of positions and the latest 100 activities.

## Public forecasts (checked against the live sources, 2026-12-01)

No key is needed for any of these. Each one is logged the moment it is first
seen (`forecasts` table, append-only), and a call may only use a forecast that
had already been logged when the call was made.

- Cleveland Fed Inflation Nowcasting: the two data files its own page loads
  (`src/sources/clevelandfed.ts`). Used for CPI, core CPI and core PCE.
- Chicago Fed Labor Market Indicators: its data index, data file and estimate
  table (`src/sources/chicagofed.ts`). Used for the unemployment rate.
- Atlanta Fed GDPNow: its RSS feed (`src/sources/gdpnow.ts`) for the current
  estimate, and its workbook (`src/sources/fedfiles.ts`) for its own track
  record: every past update and each quarter's advance estimate. GDP calls use
  how far off GDPNow was at the same number of days before each past advance
  estimate (only quarters already released count).
- New York Fed Staff Nowcast: its download file (`src/sources/fedfiles.ts`),
  the cross-check for GDP: no GDP call when it and GDPNow differ by more than 1
  point.
- Atlanta Fed Market Probability Tracker: its data file, logged only. It gives
  the chances for average 3-month SOFR over windows that each span more than
  one FOMC meeting, so it cannot be read as the rate after a single meeting,
  which is what the Kalshi rate markets ask. CME FedWatch: not available (CME
  blocks automated reads and has no free data feed).

- National Weather Service API (`src/sources/nws.ts`): each station's grid
  forecast of the daily high and low, and the daily climate report with the
  readings. Used for the daily temperature markets. The service gives one
  number, not a spread, so the spread is measured from this tool's own log of
  forecasts against readings; the weather desk only logs until it has 150
  station-days of each kind (about a week).

Not built, and why: CME FedWatch has no public data feed (its site refuses
automated reads), there is no public nowcast for payrolls, and BLS's own API
refuses unregistered callers from shared addresses.

## News and sentiment (checked against the live sources, 2026-12-01)

- News: public RSS feeds (`src/desks/news/rules.ts`, `src/sources/rss.ts`):
  Federal Reserve press releases, the White House, BBC, NPR, the Guardian, the
  New York Times, Politico, Google News (top stories, and an economy and Fed
  search, which carries AP, CNBC and others that refuse direct reads), PR
  Newswire and the Bureau of Labor Statistics. Only the headline, a short summary, the link
  and the times are kept. AP, CNBC and BLS refuse automated reads.
- Alpaca's news API joins the feeds when `ALPACA_API_KEY_ID` and
  `ALPACA_API_SECRET_KEY` are set in Vercel (`src/sources/apis.ts`).
- Released figures: FRED first releases (CPI, core CPI, core PCE,
  unemployment, payrolls, ADP, GDP, jobless claims) are logged as actuals when
  `FRED_API_KEY` is set in Vercel.
- Which sources answer from Vercel is checked once a day (`src/jobs/probe.ts`,
  one log line per host, beside what the build container saw).
- Sentiment also logs Bluesky post counts for bitcoin, ethereum and solana
  (`api.bsky.app`, no key; counts only, no post text).
- Sentiment: Stocktwits' public symbol stream for BTC, ETH and SOL
  (`src/sources/stocktwits.ts`). Only counts of messages tagged bullish or
  bearish are kept. It is logged only: no rule turns it into calls yet,
  because that crowd leans one way most of the time and its usual level has
  to be measured first. Reddit and Bluesky's public search refuse automated
  reads without an account.

## Added 2026-12-01 (second batch)

- First releases (ALFRED vintages): each inflation figure's first release
  and the day it came out (`alfred` actuals). The inflation nowcast's track
  record is measured against these, not revised figures; a month without one
  falls back to the nowcast file's figure, and each fallback is logged.
- Weather: the ECMWF ensemble (51 members) from Open-Meteo at each station's
  own position and local day (`src/sources/openmeteo.ts`). A market's odds are
  the average of the members' whole-degree share in its range and the NWS
  forecast's own track record. Kalshi's daily temperature markets settle "according to The
  Weather Company" for the station their rules name; Polymarket US's settle on
  the NWS daily climate report. The track record uses the NWS climate report
  for both.
- Fees: a daily job checks the fee model against the fees on the owner's
  real Kalshi fills (`src/jobs/fees.ts`); a difference of more than a cent on
  any order shows on Source Health. Polymarket US trade records carry no fee.
- News: the minutes from each headline to the market's first 2-cent move, and
  the median per feed (Spreads page).
- Logged only: Wikipedia pageviews for people named in politics and culture
  markets; Bluesky post counts; Apple's app charts; Google's trending searches;
  Deribit options-implied odds for bitcoin and ether markets
  (`src/jobs/options.ts`); PredictIt and Manifold matched by text
  (`src/jobs/crowds.ts`); official data (`src/jobs/official.ts`): NY Fed SOFR and
  EFFR, the Treasury yield curve, Freddie Mac mortgage rates, NASA and NOAA
  global temperature, USGS earthquakes, the National Hurricane Center.
- Federal Register presidential documents join the news feeds.
- `src/jobs/probe.ts` asks every source from Vercel once a day (and at once
  when the list changes) and logs which side refuses.
- International Polymarket (`src/sources/polyintl.ts`, `src/jobs/polyintl.ts`, hourly cron):
  polymarket.com's public market list, read only. US users cannot trade there,
  so it is never a venue for calls. Open YES/NO markets (sports left out) are
  matched to watched markets by wording, equal numbers, equal negations and
  deadlines within three days, and logged as `crowd.polyintl`. The Spreads page
  lists the largest differences. A wording match is not a checked match.
- Keyed sources (`src/sources/keyed.ts`, `src/jobs/keyed.ts`, hourly cron, each
  service on its own schedule with its own Source Health line, logged only):
  BEA GDP (table T10101), Census advance retail sales (MARTS), EIA gasoline and
  WTI prices (read through FRED, since EIA's own API refuses Vercel), NOAA daily station highs and lows (checked against the Weather Service
  climate reports), Metaculus community forecasts (matched to watched markets
  like PredictIt and Manifold), Congress.gov bill actions, CourtListener
  Supreme Court opinions, YouTube views for videos named in market rules, and
  The Odds API (sports, paper study, at most 3 credits a day). Keys come from
  the variables in `.env.example`; header keys are sent as headers, and no key
  appears in a log, an error or a stored URL.

## Jobs (Vercel Cron, see `vercel.json`)

| Job | Every | What |
| --- | --- | --- |
| `kalshi-catalogue` | 30 min | Walks all open Kalshi markets once an hour, resuming where it stopped; logs catalogue changes and list prices (on change). |
| `polyus-catalogue` | 30 min | The same for Polymarket US. |
| `books` | 30 min | Order books (top 5 levels) for watched markets. |
| `watchlist` | hourly | Picks the watched markets from Settings. Each venue's list is also re-picked as soon as its hourly pass finishes, and when the watch settings are saved. |
| `resolutions` | 30 min | Results as published by each venue. |
| `pairs` | 30 min | Cross-venue matching: finds candidate pairs by text, then has the AI check them (cheap first pass, careful final check). Needs `ANTHROPIC_API_KEY`; stops at the daily spend cap and carries on after midnight ET. The careful check is asked first about the pairs whose quoted prices leave the most room for a gap, and is asked once per pair of events: other rungs of the same ladder (or names on the same list) take its answer when code can show their wording is identical apart from the outcome (`src/desks/gap/family.ts`). A match counts only under the careful-check prompt in force; older matches are checked again. |
| `gap-scan` | 30 min | For each confirmed pair, reads both order books together and writes two linked calls when a gap survives both venues' fees. |
| `news` | 30 min | Reads the public news feeds and logs each headline when first seen; pairs fresh ones with watched markets by text; a cheap AI pass rules out coincidences and a careful one says which way the news points; logs the price then, our estimate and the gap for every pair read; writes a call when the estimate beats the live price by enough. Also logs the sentiment readings. Uses its own share of the daily AI cap. |
| `data` | 30 min | The data and forecasts desk: reads the public forecasts that are due (hourly at most), reads each market's exact terms, and writes a call when a forecast puts a market's chance well away from its price. |
| `weather` | 30 min | Reads each station's forecast (hourly) and new climate reports, logs both, and looks at the daily temperature markets. Stations that do not fit in a run are first in line next run. |
| `baselines` | 30 min | Every run: the random pick matches our own calls from the last day. Once a day after 10 AM ET: draws a fixed-rule sample of watched markets and logs "always the market" and the long-shot fade on it. Later runs the same day only carry on if the first was cut short. |
| `weather-replay` | daily | Replays the weather estimate on settled markets and scores it against the market's prices (no calls). |
| `odds` | hourly | The AI odds log (no calls). Once a day after 8 AM ET it draws open markets by a fixed rule; each run reads the live order books of the next few, asks the AI for its own odds without showing it the price, and logs both in `ai_odds`, up to 20 a day inside its own share of the AI cap. |
| `book-summary` | hourly | Writes the paper book split by desk and category, settled and open, to the logs (read-only). |

All jobs start together, on the hour and at half past (the hourly ones on the hour, `weather-replay` once a day at half past), so the
database sleeps between runs instead of staying awake all day. A timer such as "read at most
hourly" counts as due when it is within 5 minutes (`src/lib/schedule.ts`), so start-time drift
never pushes a read to the run after next.
Each job has a 40-second budget (60 for `data` and `weather`, 150 for `pairs` and `news`, 230 for `odds`), saves its place, and continues next run.
A job holds a lease while it runs, so two runs of the same job never overlap.
Every job reports to Source Health; failures and fallbacks are logged, and
each run writes a one-line summary to the Vercel logs (counts and errors). When the last job of
a run ends, two more lines (`strain`, `databaseTime`) say whether the shared server was held up,
how long jobs waited for a database connection, and which reads held one longest.
The matching and news jobs also write one line per AI decision (market ids,
titles, verdict and reason), and every single-market call writes one line, so
decisions and calls can be reviewed from the logs. Log lines never contain a
key.

To run a job by hand, use the Vercel CLI while signed in as the owner:

```bash
vercel crons run /api/cron/watchlist
```

Database changes go in a new numbered migration in `src/db/migrations.ts`;
a migration that has shipped is never edited (`tests/migrations.test.ts`).

## Rules, calls and the ledger

- Everything that shapes a call lives in `src/rules/` and `src/desks/`: the
  fee and fill models, the gap arithmetic, scoring, the matching gates and
  both AI prompts. `src/rules/version.ts` fingerprints all of it; every call
  and pair decision records the version it was made under. The rules are not
  frozen yet, so every call is a trial.
- Desks. Each is scored on its own line.
  - `gap`: cross-venue gaps (`src/desks/gap`, `src/rules/gap.ts`).
  - `data.weather`: daily high and low temperature markets against the
    Weather Service forecast for the station the rules name
    (`src/desks/data/weather.ts`). No call once the day has begun at the
    station. **Calls stopped on Dec 14, 2026** (`WEATHER_RULES.makeCalls`):
    calls made Dec 9-14 lost about 30% before fees, worse than the matched
    random pick, because the estimate's chances did not track what happened.
    Forecasts and readings are still logged and estimates still worked out;
    no call is written until a rebuilt estimate beats the market's prices on
    the days already logged and the owner turns calls back on.
    The estimate's second version (`src/desks/data/weatherModel.ts`, Dec 14):
    the forecast is the average of the Weather Service forecast and the
    ensemble's middle value (the raw share of ensemble runs is no longer
    used); each station's own lean is its average past miss, pulled toward
    zero while it has few days; the spread is all stations' misses with each
    station's lean taken out. Needs 7 days of the station's own record and
    150 station-days in all. The replay (`src/desks/data/weatherReplay.ts`,
    Scoreboard) reruns both versions on every settled weather market at 24
    and 12 hours before the day, with only what was known then, and scores
    them against the market's own prices (Brier score, and the paper calls
    each would have made, after fees).
  - `data.inflation`, `data.jobs`, `data.gdp`: public forecasts against the
    market (`src/desks/data`). `terms.ts` reads what each market needs from the
    venue's own fields with strict patterns and skips, with the reason, anything
    it cannot read exactly. `model.ts` turns a forecast into a probability:
    inflation from how far off the nowcast was at the same distance from each
    past release, unemployment from the percentiles the source publishes, GDP
    from the source's published track record. No call is made on a release day
    or after it. A market is called once per view: again only when our own
    estimate has moved. **Inflation and jobs calls stopped on Dec 15, 2026**
    (`DATA_RULES.makeCalls`), at the owner's word: both lost money betting
    against the market's price (inflation: 42 calls scored, 26% right, Brier
    0.142 against the market's 0.076). Estimates are still worked out and
    logged; no call is written until a replay shows them beating the market
    and the owner turns them back on. Calls already made stay in the book.
  - `news`: news reaction (`src/desks/news`). The desk does not guess a
    probability from a headline. It starts from the market's own price just
    before the headline came out and moves it by a fixed step in the direction
    the careful reading gives (or to near-certainty when the headline reports
    the settling event itself). Every pair read is logged in `news_checks`
    with the headline's first-seen time, the price then, our estimate and the
    gap, whether or not a call follows. A call needs the news to be fresh.
  - `base.market`, `base.longshot`, `base.random`: the baselines
    (`src/desks/base`). They take the market's own price as their probability
    and differ only in the side they buy. They are scored but never take a
    place in the paper book. Since Dec 6, 2026 (owner's decision): they sample
    only markets with a bid and an ask logged in the last 3 hours, the random
    pick calls only markets priced 35-65¢, and no baseline call is made when
    its fill would average more than 2¢ above the best price shown. Since Dec
    8, 2026 (owner's decision) the random pick no longer uses the daily
    sample: for each first call with a fill from our own desks (not the
    cross-venue spread desk) it makes one random call on a watched market in
    the same category, with between half and twice that call's time to close,
    priced 35-65¢. It tries on every run (every 30 minutes) for 24 hours.
- The AI odds log (`src/desks/odds`, `/odds`, `odds` export; owner's decision,
  Dec 29, 2026): a test, not a desk. It writes no call and never touches the
  paper book. It asks whether the AI's own odds beat the market's price, on
  events that have not happened yet, so the AI cannot already know the answer.
  - Drawn by hash from open markets closing in 12 hours to 14 days, priced
    5-95¢ with a spread of 5¢ or less, one per event ever, categories in turn.
  - The AI (`claude-opus-5-6`) may search the web up to 3 times; sites that
    show odds are left out of its searches, and it says when it saw some.
  - A forecast is scored only after the close time known when it was made, so
    markets that settle early do not tilt the score.
  - Fixed before the first forecast (`ODDS_RULES.score`): a verdict needs 200
    scored forecasts, and "beats the market" needs the whole 95% range of the
    Brier score difference above zero, using the wider of redrawing forecasts
    and redrawing closing days. The what-if bets (5¢ edge after fees, $100, at
    the live book) must also have made money.
  - Each row carries its own version; forecasts made under another version are
    listed but not mixed into the score.
- `src/lib/calls.ts` is the only place a call is written. It refuses a price
  or a source read after the moment of the call, and a fill the logged depth
  cannot support. The database enforces the same with a constraint.
- `src/lib/ledger.ts` is the one ledger. Pages and CSV exports all read it.
- How calls are judged (`src/rules/scoring.ts`, `src/rules/measures.ts`): Brier
  score and log loss against the market's midpoint at the call; hit rate;
  calibration in ten equal bins (ours and the market's, on the same calls);
  closing line value (our side's midpoint in the last two-sided price logged
  before the market closed, less what was paid; while a market is open the
  same yardstick is shown as "move so far", not final); each desk's earlier and
  later half; and a luck test: 2,000 tries of random sides on the same calls at
  the logged prices and depth, where calls on one release, one station and
  day, or one event share a coin. Later prices only measure a call; they never
  change it.
- Selling early, after the fact (Calls page and each call's page; the `ledger`
  export): what selling the call's whole paper fill would have made or lost at
  the best and the worst moment logged between the call and the close, sold
  into our side's bids shown (best first) after the buying and selling fee,
  with the time left then; a call's page also lists each day (Eastern Time):
  its highest, lowest and last bid. Markets with a call stay on the watch list
  (order books every 30 minutes) until they close. The paper book still holds
  every call to its result.
- Taking profit at 89¢, a rule set in advance and compared after the fact
  (Scoreboard, Calls, each call's page; `ledger` and `scoreboard` exports): at
  the first price logged after the call where our side's best bid is 89¢ or
  more, sell the whole fill into the bids shown after the selling fee, holding
  whatever they could not take to the result. Only for first calls bought
  below 89¢, not the cross-venue spread desk. Compared with holding the same
  calls to their result; it never changes a call, a score or the paper book.
- The paper book's settings (Settings page): dollars a position, new positions
  a day, desks, categories, Michigan study markets, starting paper cash (a
  position the book cannot pay for is skipped; money comes back only when a
  position settles), the smallest edge to take, and the most positions open at
  once. Changing them re-runs the book from the same calls.
- Paper book over time, at the top of the Calls page (`src/lib/equity.ts`):
  settled positions after fees, plus open positions marked at our side's
  midpoint in the last two-sided price logged by each moment (no exit fee).
  The paper book only; the baselines are never in it. Display only: it changes
  no call, score or result.
- RSS feed at `/feed.xml`: each new call from our own desks (first calls,
  no repeats) and each call's result once published, newest first, 100 items.
  `?baselines=1` adds the comparison strategies, `?desk=news` keeps one desk,
  `?results=0` leaves out results. It sits behind the same sign-in as every
  page, so the reader must send the site's username and password.
- CSV exports: `calls` (each call as logged, with notes), `ledger` (each call's
  result, score, hit, closing line and luck group), `book` (positions and the
  ideas not taken, with why), `scoreboard` (every desk measure),
  `calibration` (the chart numbers), plus `markets`, `snapshots`,
  `resolutions`, `pairs`, `forecasts`, `news` and `odds`.
- Kalshi's base fee rate (0.07) is not confirmed against Kalshi's fee
  schedule; see `src/rules/fees.ts`. A freeze is blocked until it is.

## Owner setup (Vercel)

1. Storage: add a Neon Postgres database to the project (sets `DATABASE_URL`).
2. Environment variables: `BASIC_AUTH_USER`, `BASIC_AUTH_PASSWORD`,
   `CRON_SECRET` (any long random string). Later steps add the venue and
   Anthropic keys listed in `.env.example`.
3. Redeploy. The schema is created automatically on first use.

## Develop

```bash
npm install
npm run check   # typecheck, tests (needs a local Postgres), build
```

Tests use `TEST_DATABASE_URL`, or `postgres://predict:predict@localhost:5432/predict_test`.
