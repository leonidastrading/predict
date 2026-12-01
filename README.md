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

## Jobs (Vercel Cron, see `vercel.json`)

| Job | Every | What |
| --- | --- | --- |
| `kalshi-catalogue` | 5 min | Walks all open Kalshi markets once an hour, resuming where it stopped; logs catalogue changes and list prices (on change). |
| `polyus-catalogue` | 10 min | The same for Polymarket US. |
| `books` | 5 min | Order books (top 5 levels) for watched markets. |
| `watchlist` | hourly | Picks the watched markets from Settings. Each venue's list is also re-picked as soon as its hourly pass finishes, and when the watch settings are saved. |
| `resolutions` | 30 min | Results as published by each venue. |
| `pairs` | 10 min | Cross-venue matching: finds candidate pairs by text, then has the AI check them (cheap first pass, careful final check). Needs `ANTHROPIC_API_KEY`; stops at the daily spend cap and carries on after midnight ET. The careful check is asked first about the pairs whose quoted prices leave the most room for a gap, and is asked once per pair of events: other rungs of the same ladder (or names on the same list) take its answer when code can show their wording is identical apart from the outcome (`src/desks/gap/family.ts`). A match counts only under the careful-check prompt in force; older matches are checked again. |
| `gap-scan` | 5 min | For each confirmed pair, reads both order books together and writes two linked calls when a gap survives both venues' fees. |

Each job has a 40-second budget, saves its place, and continues next run.
A job holds a lease while it runs, so two runs of the same job never overlap.
Every job reports to Source Health; failures and fallbacks are logged, and
each run writes a one-line summary to the Vercel logs (counts and errors).
The matching job also writes one line per AI decision (market ids, titles,
verdict and reason), so the decisions can be reviewed from the logs. Log lines
never contain a key.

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
- `src/lib/calls.ts` is the only place a call is written. It refuses a price
  or a source read after the moment of the call, and a fill the logged depth
  cannot support. The database enforces the same with a constraint.
- `src/lib/ledger.ts` is the one ledger. Pages and CSV exports all read it.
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
